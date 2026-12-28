import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { branch, digest, git, gitEnv, landed, owned, Rejected, requireFact } from '../proposal/proposal.mjs';

const sha = /^[0-9a-f]{40}$/;
const record = '.contractual/release.json';
const safeName = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const errorCodes = new Set([
  'invalid-publication-request', 'approval-mismatch', 'publication-policy',
  'archive-unavailable', 'package-unavailable', 'registry-unavailable', 'publication-incomplete',
]);
const deliveryErrors = new Set([
  'pending', 'unresolved', 'pack-failed', 'npm-unavailable', 'identity-conflict', 'integrity-failure',
  'content-conflict', 'approval-mismatch', 'private', 'denied', 'recheck', 'defer', 'retry',
]);

export function trustedEvent(env, event, requested, mode = 'false', groupTag = '') {
  const readOnly = mode === 'true';
  requireFact((mode === 'false' || readOnly && sha.test(requested)), 'Verification needs an explicit approval SHA');
  const repository = env.GITHUB_REPOSITORY;
  const target = event.repository?.default_branch;
  const push = env.GITHUB_EVENT_NAME === 'push';
  const tagged = push && groupTag && env.GITHUB_REF === 'refs/tags/' + groupTag;
  requireFact(!groupTag || (groupTag.length <= 248 && /^[0-9a-f]{7}-[a-z]+-[a-z]+-[a-z]+$/.test(groupTag)),
    'Invalid group tag');
  requireFact(!tagged || (event.ref === env.GITHUB_REF && event.created === true &&
    (!requested || requested === env.GITHUB_SHA)), 'Only an exact group tag creation is eligible');
  requireFact(env.GITHUB_SERVER_URL === 'https://github.com' &&
    repository === event.repository?.full_name && /^[\w.-]+\/[\w.-]+$/.test(repository) &&
    target && safeName.test(target) && (tagged || env.GITHUB_REF === 'refs/heads/' + target) &&
    sha.test(env.GITHUB_SHA), 'Require a trusted default branch checkout');
  requireFact(push ? (!requested || readOnly) && event.after === env.GITHUB_SHA && !event.deleted && !event.forced
    : env.GITHUB_EVENT_NAME === 'workflow_dispatch' && (!requested || sha.test(requested)),
    'Only a default branch push or pinned manual retry can publish');
  return { repository, target, push, readOnly, tipSha: env.GITHUB_SHA,
    before: event.before, groupTag, tagged: Boolean(tagged), approvalSha: requested || env.GITHUB_SHA };
}

// A signed commit is insufficient by itself. Bind it to both parents of
// the actual merge, the approved default branch, and the merged pull request.
export async function approval(api, context, run = git, pause) {
  const { repository, target, approvalSha, push, before, readOnly, tipSha } = context;
  requireFact(run(['rev-parse', 'HEAD']) === approvalSha &&
    run(['rev-parse', '--is-shallow-repository']) === 'false', 'Check out the approval with full history');
  const parents = run(['rev-list', '--parents', '-1', approvalSha]).split(' ');
  const [, baseSha, proposalSha] = parents;
  const current = run(['ls-tree', approvalSha, '--', record]);
  if (push && !context.tagged && !readOnly && (!baseSha || current === run(['ls-tree', baseSha, '--', record]))) return null;
  requireFact(parents.length === 3 && sha.test(baseSha) && sha.test(proposalSha) &&
    (!push || context.tagged || readOnly || before === baseSha) && current.startsWith('100644 blob ') &&
    current !== run(['ls-tree', baseSha, '--', record]), 'Expected one merged release record and two exact parents');
  const facts = await landed(api, { repository, target, needsPR: () => true }, [approvalSha], pause);
  const number = facts[0].number;
  const pr = await api('pulls/' + number);
  requireFact(pr.number === number && pr.state === 'closed' && pr.merged === true &&
    pr.merge_commit_sha === approvalSha && pr.title === 'Version Contracts' &&
    pr.user?.id === 41898282 && pr.user.login === 'github-actions[bot]' && pr.user.type === 'Bot' &&
    pr.head?.repo?.full_name === repository && pr.head.ref === branch && pr.head.sha === proposalSha &&
    pr.base?.repo?.full_name === repository && pr.base.ref === target,
    'Only a merged same-repository Version Contracts PR is eligible');
  const signed = await owned(api, proposalSha, { isAncestor: candidate => candidate === baseSha });
  requireFact(signed.tree === run(['rev-parse', approvalSha + '^{tree}']) &&
    signed.tree === run(['rev-parse', proposalSha + '^{tree}']) &&
    signed.bodyHash === digest((pr.body || '').replaceAll('\r\n', '\n').trimEnd()),
    'Merged contents or PR body differ from the signed proposal');
  const release = JSON.parse(run(['show', approvalSha + ':' + record]));
  requireFact(release.producer === repository && /^[a-z]+-[a-z]+-[a-z]+$/.test(release.words) &&
    Array.isArray(release.contracts) && release.contracts.length > 0, 'Invalid approved release');
  const checked = new Map();
  for (const member of release.contracts) {
    for (const source of member.sources ?? []) {
      requireFact(Number.isSafeInteger(source.number) && source.number > 0 && sha.test(source.mergeSha) &&
        sha.test(source.headSha), 'Invalid source association');
      if (!checked.has(source.number)) checked.set(source.number, await api('pulls/' + source.number));
      const fact = checked.get(source.number);
      requireFact(fact.number === source.number && fact.merged === true && fact.merge_commit_sha === source.mergeSha &&
        fact.head?.sha === source.headSha && fact.base?.repo?.full_name === repository &&
        fact.base.ref === target, 'Source PR does not match the reviewed record');
    }
  }
  const repo = await api('');
  requireFact(repo.full_name === repository && repo.default_branch === target,
    'Repository or default branch changed');
  const tip = (await api('git/ref/heads/' + target)).object.sha;
  requireFact(sha.test(tip) && (tip === approvalSha ||
    run(['rev-list', '--first-parent', baseSha + '..' + tip]).split('\n').includes(approvalSha)),
    'Approval is absent from current default branch first-parent history');
  const request = { protocolVersion: 1, repository, branch: target, baseSha, proposalSha, approvalSha };
  if (context.groupTag) {
    requireFact(context.groupTag === approvalSha.slice(0, 7) + '-' + release.words, 'Group tag differs from approval');
    await verifyTag(api, context.groupTag, approvalSha);
    request.groupTag = context.groupTag;
  }
  if (readOnly) {
    // Reject a stale repair even if a newer approval was later reverted to
    // identical bytes. The current release record must still originate here.
    requireFact(context.groupTag || (tip === tipSha && run(['ls-tree', tip, '--', record]) === current &&
      run(['log', '--first-parent', '-1', '--format=%H', tip, '--', record]) === approvalSha),
      'A newer release record or a different default branch tip superseded this verification');
    request.readOnly = true;
  }
  return { request, release, number };
}

export async function verifyTag(api, groupTag, approvalSha) {
  const ref = await api('git/ref/tags/' + groupTag);
  requireFact(ref.ref === 'refs/tags/' + groupTag && ref.object?.type === 'commit' &&
    ref.object.sha === approvalSha, 'Need the approved lightweight tag at the full approval SHA');
}

function safeEvidence(data) {
  if (!data || typeof data !== 'object') return {};
  const evidence = {};
  for (const key of ['metadataStatus', 'repositoryStatus', 'uploadStatus', 'archiveStatus']) {
    const value = data[key];
    if (Number.isInteger(value) && (value === 0 || value >= 100 && value <= 599)) evidence[key] = value;
  }
  if (typeof data.integrityAvailable === 'boolean') evidence.integrityAvailable = data.integrityAvailable;
  return { evidence };
}

// Project a complete set of independently identified receipts. A partially
// verified set is publish evidence only when the CLI also reported failure.
export function projectReceipts(result, { request, release }, incomplete) {
  const members = release.contracts.filter(c => c.npm);
  const { approvalSha, repository } = request;
  requireFact(result?.protocolVersion === 1 && result.repository === repository &&
    result.approvalSha === approvalSha && result.releaseId === approvalSha.slice(0, 7) + '-' + release.words &&
    members.length && Array.isArray(result.receipts) && result.receipts.length === members.length,
    'Incomplete or mismatched delivery report');
  const seen = new Set();
  const receipts = result.receipts.map(r => {
    const member = members.find(m => m.name === r.contract);
    requireFact(member && safeName.test(r.contract) && !seen.has(r.contract) &&
      member.npm.name === r.package && /^@[a-z0-9._-]+\/[a-z0-9._-]+$/.test(r.package) &&
      member.version === r.version && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(r.version) &&
      member.digest === r.digest && /^[0-9a-f]{64}$/.test(r.digest) &&
      (r.archiveSha256 === undefined || (r.verified && typeof r.archiveSha256 === 'string' &&
        /^[0-9a-f]{64}$/.test(r.archiveSha256))) &&
      (r.status === 'verified' && r.verified === true ||
        incomplete && r.verified === false && r.uploaded === false && deliveryErrors.has(r.status)) &&
      typeof r.attempted === 'boolean' && typeof r.uploaded === 'boolean' && (!r.uploaded || r.attempted) &&
      (!request.readOnly || !r.attempted && !r.uploaded && !r.evidence?.uploadStatus),
      'Unverified or unexpected package receipt');
    seen.add(r.contract);
    return { contract: r.contract, package: r.package, version: r.version, digest: r.digest,
      ...(r.archiveSha256 && { archiveSha256: r.archiveSha256 }),
      status: r.status, verified: r.verified, attempted: r.attempted, uploaded: r.uploaded, ...safeEvidence(r.evidence) };
  });
  requireFact(new Set(receipts.map(r => r.package)).size === receipts.length,
    'Duplicate registry package in approval');
  requireFact(!incomplete || receipts.some(r => !r.verified), 'Inconsistent failure report');
  return { releaseId: result.releaseId, receipts };
}

export function validateReport(result, plan) {
  return projectReceipts(result, plan, false);
}

export function invoke({ request, release }, { cli, expected, core, token, initial, temp, workspace, onReadback, cwd }) {
  requireFact(request.captureArchives ? request.readOnly && request.githubRelease && typeof onReadback === 'function'
    : !onReadback, 'Archive capture requires read-only release verification');
  const file = realpathSync(cli);
  requireFact(isAbsolute(cli) && file.startsWith(realpathSync(temp) + sep) &&
    !file.startsWith(realpathSync(workspace) + sep) && statSync(file).isFile() && sha.test(core) &&
    digest(readFileSync(file)) === expected, 'Verify the pinned CLI outside the repository');
  requireFact(!request.readOnly || !initial, 'Read-only verification cannot authorize a first publication');
  requireFact(!initial || release.contracts.some(m => m.npm && initial === m.npm.name + '@' + m.version),
    'First publication must name an approved package at this exact version');
  const home = mkdtempSync(join(temp, 'contractual-publish-'));
  try {
    const out = execFileSync(file, ['action', 'publish'], {
      cwd, input: JSON.stringify({ ...request, initial }), timeout: 330000, maxBuffer: 4 * 1024 * 1024,
      env: { ...gitEnv, HOME: home, TMPDIR: home, NODE_AUTH_TOKEN: token },
      encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    });
    const report = JSON.parse(out);
    if (onReadback) onReadback(home, validateReport(report, { request, release }));
    return report;
  } catch (error) {
    const code = error.stderr?.trim();
    let detail = '';
    let incomplete;
    try {
      const report = JSON.parse(error.stdout);
      if (code === 'publication-incomplete' && error.status === 1) {
        incomplete = projectReceipts(report, { request, release }, true);
      }
      const failed = report.receipts?.find(r => deliveryErrors.has(r.status));
      if (failed) {
        detail = ' (' + failed.status + ')';
        const { evidence } = safeEvidence(failed.evidence);
        if (evidence) detail += ' ' + JSON.stringify(evidence);
      }
    } catch { /* Never print raw subprocess output. */ }
    const failure = new Rejected((errorCodes.has(code) ? code : 'Could not verify registry delivery') + detail);
    if (incomplete && onReadback) onReadback(home, incomplete);
    if (incomplete) failure.incomplete = incomplete;
    throw failure;
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
}
