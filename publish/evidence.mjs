import { randomUUID } from 'node:crypto';
import { realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { digest, requireFact } from '../proposal/proposal.mjs';
import { projectPublication, selectApprovals } from './dist/policy.js';

// The caller has already recomputed Git and API approval facts. Never accept a
// release report (or an unqualified manual dispatch) as a write grant.
export async function confirmSelection(context, plan, id, explicitSha) {
  const { approvalSha, push, readOnly } = context;
  const releaseId = approvalSha.slice(0, 7) + '-' + plan.release.words;
  requireFact(push || readOnly || (id && explicitSha === approvalSha), 'Manual publication needs release-id and approval-sha');
  requireFact(!id || id === releaseId, 'Requested release does not match the verified approval');
  const { selected } = await selectApprovals(context.tagged ? { trigger: 'tag', tag: context.groupTag } : {
    trigger: push ? 'automatic' : 'manual', releaseId: id || releaseId, approvalSha,
  }, {
    trusted: true, branch: plan.request.branch,
    approvals: [{ approvalSha, releaseId, tag: !!context.groupTag, complete: false }],
    verify: target => plan.request.approvalSha === target.approvalSha &&
      plan.request.repository === context.repository && plan.release.producer === context.repository,
  });
  requireFact(selected.length === 1, 'Requested release does not match the verified approval');
}

export function workflowRun(env, context) {
  const { repository, approvalSha } = context;
  const runId = Number(env.GITHUB_RUN_ID);
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  requireFact([runId, attempt].every(n => Number.isSafeInteger(n) && n > 0), 'Missing workflow run identity');
  const temp = realpathSync(env.RUNNER_TEMP);
  const workspace = realpathSync(env.GITHUB_WORKSPACE);
  requireFact(isAbsolute(temp) && temp !== workspace && !temp.startsWith(workspace + sep) && !/[\r\n]/.test(temp),
    'Evidence must be outside the producer checkout');
  return {
    run: { repository, mode: 'publish', approvalSha, sourceSha: approvalSha, runId, attempt },
    path: join(temp, 'contractual-publish-' + randomUUID() + '.json'),
  };
}

// Only validated receipt fields enter this projection, never raw CLI output.
export function emitEvidence({ run, path }, number, { releaseId, receipts }, output, summary, token) {
  const url = 'https://github.com/' + run.repository + '/pull/' + number;
  const result = projectPublication({
    ...run, releaseId, links: { versionPR: url },
    deliveries: receipts.map(r => ({
      name: r.package, version: r.version, newlyUploaded: r.uploaded, verified: r.verified,
      ...(!r.verified && { error: r.status }),
    })),
    requiredGitHubOperationsSucceeded: true,
  }, path, '1', value => value.replaceAll(token, '***'));
  const record = JSON.parse(result.reports[path]);
  const contents = JSON.stringify({ ...record, receipts }, null, 2) + '\n';
  writeFileSync(path, contents, { flag: 'wx', mode: 0o600 });
  for (const [key, value] of Object.entries(result.outputs)) output(key, value);
  output('report-sha256', digest(contents));
  output('pr-number', number);
  output('approval-sha', run.approvalSha);
  output('release-id', releaseId);
  output('receipts', JSON.stringify(receipts));
  output('status', result.failed ? record.status : 'verified');
  summary(result.summary);
  summary('\nVersion Contracts [#' + number + '](' + url + ') · ' + run.approvalSha + '\n');
  for (const receipt of receipts) {
    summary('- `' + receipt.package + '@' + receipt.version + '` · ' + receipt.status +
      ' · reviewed SHA-256 `' + receipt.digest + '`');
  }
}
