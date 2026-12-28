import { digest, requireFact } from '../proposal/proposal.mjs';
import { marker } from '../review/report.mjs';
import { finalizePublication } from '../publish/dist/finalization.js';
import { verifyTag } from '../publish/publish.mjs';
import { generatedBlock, list } from './github.mjs';

const bot = user => user?.id === 41898282 && user.login === 'github-actions[bot]' && user.type === 'Bot';
const positive = id => Number.isSafeInteger(id) && id > 0;

async function verifiedRelease(api, run) {
  const found = await api('releases/tags/' + run.releaseId, { optional: true });
  if (found === null) return;
  requireFact(positive(found.id) && found.tag_name === run.releaseId && found.draft === false &&
    found.html_url === 'https://github.com/' + run.repository + '/releases/tag/' + run.releaseId &&
    bot(found.author) && (found.name == null || typeof found.name === 'string') && generatedBlock(found.body, 'downloads', true),
    'Cannot edit an unrelated or ambiguous release');
  return { id: found.id, url: found.html_url, title: found.name ?? '', body: found.body, immutable: found.immutable !== false };
}

async function unchanged(api, run, previous) {
  const live = await verifiedRelease(api, run);
  requireFact(live && !live.immutable && live.id === previous.id && live.title === previous.title && live.body === previous.body,
    'Release changed during finalization');
  await verifyTag(api, run.releaseId, run.approvalSha);
}

function matchAsset(assets, file) {
  const matches = assets.filter(a => a.name === file.name);
  if (!matches.length) return false;
  const asset = matches[0];
  requireFact(matches.length === 1 && positive(asset.id) && asset.state === 'uploaded' &&
    asset.size === file.bytes.length && asset.digest === 'sha256:' + digest(file.bytes),
    'Conflicting or incomplete release asset. Inspect before retrying.');
  return true;
}

async function deliver(api, input) {
  const { run } = input;
  const project = async (release, archives) => {
    const result = await finalizePublication({ ...input, features: { release: true, comments: false }, release, archives });
    requireFact(result.errors.length === 0, 'Cannot verify release evidence');
    return result;
  };
  await verifyTag(api, run.releaseId, run.approvalSha);
  let current = await verifiedRelease(api, run);
  if (!current) {
    // Publish initial notes without promising a download. A lost response
    // leaves an identifiable release that the next invocation can resume.
    const { creates } = await project(undefined, []);
    requireFact(creates.length === 1, 'Missing authorized announcement');
    await verifyTag(api, run.releaseId, run.approvalSha);
    const created = await api('releases', { method: 'POST', body: { ...creates[0], target_commitish: run.approvalSha } });
    current = await verifiedRelease(api, run);
    requireFact(current && current.id === created.id && current.title === creates[0].name &&
      current.body === creates[0].body, 'Could not confirm the new release');
  }
  if (current.immutable) return { url: current.url, immutable: true, available: 0 };

  const { updates, attachments } = await project(current, input.archives);
  const path = 'releases/' + current.id + '/assets';
  if (attachments.length) {
    const existing = await list(api, path);
    // Validate all existing files before sending the first byte.
    const missing = attachments.filter(file => !matchAsset(existing, file));
    for (const file of missing) {
      await unchanged(api, run, current);
      await api(path + '?name=' + encodeURIComponent(file.name), { method: 'POST', body: file.bytes });
    }
    const after = await list(api, path);
    requireFact(attachments.every(file => matchAsset(after, file)), 'Could not confirm all GitHub downloads');
  }
  if (updates.length) {
    await unchanged(api, run, current);
    const { name, body } = updates[0];
    await api('releases/' + current.id, { method: 'PATCH', body: {
      ...(name && { name }), ...(body !== current.body && { body }),
    } });
    const after = await verifiedRelease(api, run);
    requireFact(after && after.id === current.id && after.title === (name ?? current.title) &&
      after.body === body, 'Could not confirm refreshed release');
  }
  return { url: current.url, immutable: false, available: attachments.length };
}

async function review(api, number, key) {
  const rows = (await list(api, 'issues/' + number + '/comments')).filter(c => bot(c.user) &&
    [marker, '<!-- contractual-bot -->'].some(prefix => c.body?.startsWith(prefix + '\n')));
  if (!rows.length) return;
  requireFact(rows.length === 1 && positive(rows[0].id) && generatedBlock(rows[0].body, key, false),
    'Ambiguous check comment');
  return { number, id: rows[0].id, body: rows[0].body, accessible: true };
}

async function notify(api, input, result) {
  const numbers = new Set(input.approvedPackages.filter(p =>
    input.report.receipts.some(r => r.package === p.name && r.verified))
    .flatMap(p => input.sources[p.contract].map(s => s.number)));
  const comments = [];
  for (const number of numbers) {
    try {
      const row = await review(api, number, input.run.releaseId);
      if (row) comments.push(row);
    } catch { result.feedback.push({ number, error: 'Check comment unavailable.' }); }
  }
  const updateComment = async (id, body) => {
    const original = comments.find(c => c.id === id);
    const latest = await review(api, original.number, input.run.releaseId);
    requireFact(latest?.id === id && latest.body === original.body && body.length <= 64000,
      'Comment changed during finalization');
    await api('issues/comments/' + id, { method: 'PATCH', body: { body } });
    const after = await review(api, original.number, input.run.releaseId);
    return { ok: after?.id === id && after.body === body };
  };
  const checked = await finalizePublication({ ...input, features: { release: false, comments: true },
    comments, updateComment, archives: [], links: { ...input.links, release: result.release?.url } });
  requireFact(!checked.errors.length, 'Cannot verify comment evidence');
  result.feedback.push(...checked.feedback);
}

// Called only after reconstructing Git approval and registry readback in this
// job. Neither an artifact nor a GitHub inventory entry can authorize a write.
export async function applyEffects(api, plan, run, report, archives, enabled) {
  const { request, release } = plan;
  const verifyApproval = ({ approvalSha, releaseId }) => request.readOnly &&
    request.repository === run.repository && request.approvalSha === approvalSha &&
    releaseId === approvalSha.slice(0, 7) + '-' + release.words &&
    (!enabled.release || request.groupTag === releaseId);
  const verifyArchive = file => report.receipts.some(r => r.verified && r.package === file.package.name &&
    r.version === file.package.version && r.archiveSha256 === digest(file.bytes));
  const input = {
    run, report, verifyApproval, verifyArchive, archives, approvalDate: plan.approvalDate,
    approvedPackages: release.contracts.filter(c => c.npm).map(c => ({
      contract: c.name, name: c.npm.name, version: c.version,
      prior: c.prior, type: c.type, changesets: c.changesets,
    })),
    gitOnly: release.contracts.filter(c => !c.npm).map(c => c.name),
    sources: Object.fromEntries(release.contracts.map(c => [c.name, (c.sources || []).map(s => ({
      number: s.number, landedSha: s.mergeSha,
    }))])),
    links: { versionPR: 'https://github.com/' + request.repository + '/pull/' + plan.number },
  };
  requireFact(!archives.length || enabled.attachments && enabled.release, 'Uploads disabled');
  const checked = await finalizePublication({ ...input, features: enabled });
  requireFact(!checked.errors.length && checked.attachments.length === archives.length, 'Invalid finalization evidence');
  const result = { feedback: [], verifiedUploads: checked.verifiedUploads };
  if (enabled.release) result.release = await deliver(api, input);
  if (enabled.comments) await notify(api, input, result);
  return result;
}
