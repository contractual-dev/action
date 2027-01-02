import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { digest, Rejected, requireFact } from '../proposal/proposal.mjs';
import { invoke, projectReceipts, validateReport } from '../publish/publish.mjs';

export function features(input, operation = 'finalize') {
  requireFact(['finalize', 'release', 'notify'].includes(operation), 'Unknown delivery operation');
  const flag = key => {
    const value = input(key) || 'false';
    requireFact(['true', 'false'].includes(value), 'Expected explicit boolean inputs');
    return value === 'true';
  };
  const legacy = operation === 'finalize';
  const release = legacy ? flag('release') : operation === 'release';
  const attachments = operation !== 'notify' && flag('attachments');
  const comments = legacy ? flag('comments') : operation === 'notify';
  requireFact(!attachments || release, 'Attachment upload needs an enabled release');
  requireFact(!release || input('group-tag'), 'Release requires an existing group tag');
  requireFact(!(release || comments) || flag('same-audience'), 'Confirm audience before disclosing release information');
  return { release, attachments, comments };
}

function checkedBytes(path, dir, expected, limit) {
  const file = realpathSync(path);
  const stat = lstatSync(path);
  requireFact(isAbsolute(path) && file.startsWith(realpathSync(dir) + sep) && stat.isFile() &&
    stat.nlink === 1 && stat.size > 0 && stat.size <= limit && /^[0-9a-f]{64}$/.test(expected),
    'Expected a bounded runner-owned file');
  const bytes = readFileSync(file);
  requireFact(digest(bytes) === expected, 'Transferred bytes differ from expected digest');
  return bytes;
}

// An artifact is untrusted data. Verify the job digest, bind it to this run
// and attempt, and project only the producer's approved contract identities.
export function readReport({ path, expected, temp, workspace }, run, plan) {
  requireFact(!realpathSync(path).startsWith(realpathSync(workspace) + sep), 'Report must be outside checkout');
  const report = JSON.parse(checkedBytes(path, temp, expected, 4 * 1024 * 1024));
  requireFact(report.version === '1' && Object.keys(run).every(k => report[k] === run[k]) &&
    report.requiredGitHubOperationsSucceeded === true, 'Evidence identity mismatch');
  const { receipts } = projectReceipts({ protocolVersion: 1, ...run, receipts: report.receipts },
    { ...plan, request: { ...plan.request, readOnly: false } }, report.status !== 'complete');
  const verified = receipts.filter(r => r.verified);
  requireFact(verified.every(r => r.archiveSha256) &&
    (verified.length === receipts.length ? 'complete' : verified.length ? 'partial' : 'failed') === report.status &&
    Array.isArray(report.deliveries) && report.deliveries.length === receipts.length &&
    receipts.every(r => report.deliveries.filter(d => d.name === r.package && d.version === r.version &&
      d.verified === r.verified && d.newlyUploaded === r.uploaded &&
      d.error === (r.verified ? undefined : r.status)).length === 1), 'Invalid delivery evidence');
  return { ...run, receipts, deliveries: report.deliveries };
}

// Never transfer archives between jobs. Obtain only authenticated bytes
// re-read by the pinned CLI under package read permissions in this job.
export function recheck(plan, report, enabled, options, execute = invoke) {
  requireFact(plan.request.readOnly === true && !options.initial && options.token, 'Need read-only registry verification');
  const request = { ...plan.request, githubRelease: enabled.release, captureArchives: enabled.attachments };
  const current = { ...plan, request };
  const archives = [];
  const onReadback = enabled.attachments ? (home, result) => {
    let remaining = 128 * 1024 * 1024;
    for (const r of result.receipts) {
      if (!r.verified || !report.receipts.some(prev => prev.verified && prev.package === r.package &&
        prev.archiveSha256 === r.archiveSha256)) continue;
      const bytes = checkedBytes(join(home, r.archiveSha256 + '.tgz'), home, r.archiveSha256, remaining);
      remaining -= bytes.length;
      const name = r.package.slice(1).replace('/', '-') + '-' + r.version + '.tgz';
      archives.push({ bytes, name, audience: 'same', package: { name: r.package, version: r.version } });
    }
  } : undefined;
  let now;
  try {
    now = validateReport(execute(current, { ...options, onReadback }), current);
  } catch (error) {
    if (!(error instanceof Rejected && error.incomplete)) throw error;
    now = error.incomplete;
  }
  const selected = report.receipts.filter(r => r.verified);
  requireFact(now.releaseId === report.releaseId && (!enabled.attachments || archives.length === selected.length) &&
    selected.every(r => now.receipts.some(v => v.verified && !v.attempted && !v.uploaded &&
      v.archiveSha256 === r.archiveSha256 && v.package === r.package && v.version === r.version &&
      v.digest === r.digest)), 'Fresh registry readback does not match verified members');
  return archives;
}
