import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, git, Rejected, requireFact } from '../proposal/proposal.mjs';
import { confirmSelection, workflowRun } from './evidence.mjs';
import { selectApprovals } from './dist/policy.js';
import { approval, invoke, validateReport } from './publish.mjs';

const record = '.contractual/release.json';
const fullSha = /^[0-9a-f]{40}$/;

export function manualRecovery(env, event, input) {
  const value = input('all-pending') || 'false';
  if (value === 'false') return false;
  requireFact(value === 'true' && env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    event.inputs?.['all-pending'] === 'true' &&
    !['release-id', 'approval-sha', 'group-tag', 'initial-package'].some(input) &&
    (input('verify-only') || 'false') === 'false',
    'Recovery requires an explicit all-pending dispatch without other selectors or creation grants');
  return true;
}

async function live(api, context) {
  const repo = await api('');
  const ref = await api('git/ref/heads/' + context.target);
  requireFact(repo.full_name === context.repository && repo.default_branch === context.target &&
    ref.object?.sha === context.tipSha, 'The default branch changed. Start a fresh recovery.');
}

// Register a detached HEAD without checking out a single producer-controlled
// file. Both the native CLI and approval() read Git objects at that HEAD.
async function historical(workspace, temp, sha, inspect) {
  const root = mkdtempSync(join(temp, 'contractual-history-'));
  const cwd = join(root, 'approval');
  const run = args => git(args, { cwd });
  try {
    git(['worktree', 'add', '-q', '--detach', '--no-checkout', cwd, sha], { cwd: workspace });
    try {
      return await inspect(run, cwd);
    } finally {
      git(['worktree', 'remove', '--force', cwd], { cwd: workspace });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function observe(execute, plan, options) {
  try {
    return validateReport(execute(plan, options), plan).receipts;
  } catch (error) {
    if (error instanceof Rejected && error.incomplete) return error.incomplete.receipts;
    throw error;
  }
}

async function reconcile(api, context, sha, run, options, execute) {
  const release = JSON.parse(run(['show', sha + ':' + record]));
  requireFact(release.producer === context.repository && Array.isArray(release.contracts) &&
    release.contracts.length && typeof release.words === 'string' && release.words.length <= 240 &&
    /^[a-z]+-[a-z]+-[a-z]+$/.test(release.words), 'Invalid release record');
  const releaseId = sha.slice(0, 7) + '-' + release.words;
  const identity = { approvalSha: sha, releaseId };
  if (!release.contracts.some(c => c.npm)) return { ...identity, status: 'git-only' };

  // Presence alone never authorizes a tag. GitHub must confirm the exact ref,
  // and the CLI checks the historical policy and local ref before registry I/O.
  const groupTag = run(['tag', '--list', releaseId]) === releaseId ? releaseId : '';
  const selected = { ...context, approvalSha: sha, groupTag };
  const plan = await approval(api, selected, run);
  await confirmSelection(selected, plan, releaseId, sha);
  const probe = { ...plan, request: { ...plan.request, readOnly: true } };
  const before = observe(execute, probe, options);
  if (before.every(r => r.verified)) return { ...identity, status: 'already-verified', receipts: before };
  // Missing visibility, identity conflicts and denied reads are not permission
  // to publish. Only the CLI can establish an absent version in a known package.
  if (!before.some(r => r.status === 'pending')) return { ...identity, status: 'incomplete', receipts: before };

  let fresh;
  const { selected: pending } = await selectApprovals({ trigger: 'manual', allPending: true }, {
    trusted: true, branch: context.target,
    approvals: [{ ...identity, tag: Boolean(groupTag), complete: false }],
    verify: async () => {
      fresh = await approval(api, selected, run);
      await confirmSelection(selected, fresh, releaseId, sha);
      await live(api, context);
      return fresh.number === plan.number && fresh.request.proposalSha === plan.request.proposalSha;
    },
  });
  requireFact(pending.length === 1, 'Could not confirm recovery target');
  const receipts = observe(execute, fresh, options);
  return { ...identity, status: receipts.every(r => r.verified) ? 'recovered' : 'incomplete', receipts };
}

export async function recover({ env, event, input, context, api, options, output, summary }, execute = invoke) {
  requireFact(manualRecovery(env, event, input) && !context.push && !context.readOnly && !context.groupTag &&
    !options.initial && context.approvalSha === context.tipSha, 'Invalid recovery context');
  const { run, path } = workflowRun(env, context);
  const local = args => git(args, { cwd: options.workspace });
  requireFact(local(['rev-parse', 'HEAD']) === context.tipSha &&
    local(['rev-parse', '--is-shallow-repository']) === 'false', 'Recovery requires full default branch history');
  await live(api, context);
  const history = local(['rev-list', '--first-parent', '--reverse', context.tipSha, '--', record])
    .split('\n').filter(Boolean);
  requireFact(history.every(s => fullSha.test(s)) && new Set(history).size === history.length, 'Invalid approval history');
  const outcomes = [];
  for (const sha of history) {
    try {
      outcomes.push(await historical(options.workspace, options.temp, sha,
        (read, cwd) => reconcile(api, context, sha, read, { ...options, cwd }, execute)));
    } catch {
      // Do not expose raw GitHub responses, repository content or CLI errors.
      outcomes.push({ approvalSha: sha, status: 'blocked' });
    }
  }
  const failed = outcomes.some(r => ['incomplete', 'blocked'].includes(r.status));
  const receipts = outcomes.flatMap(r => r.receipts || []);
  const uploaded = receipts.filter(r => r.uploaded && r.verified).map(r => ({ name: r.package, version: r.version }));
  const status = failed ? receipts.some(r => r.verified) ? 'partial' : 'failed' : 'complete';
  const report = { version: '1', mode: 'recovery', repository: run.repository, runId: run.runId,
    attempt: run.attempt, sourceSha: context.tipSha, status, outcomes };
  const contents = JSON.stringify(report, null, 2) + '\n';
  writeFileSync(path, contents, { flag: 'wx', mode: 0o600 });
  // This is not a single-release handoff to the GitHub finalizer.
  output('recovery-report-path', path);
  output('recovery-report-sha256', digest(contents));
  output('report-version', '1');
  output('source-sha', context.tipSha);
  output('publish-status', status);
  output('status', failed ? status : 'verified');
  output('published', String(uploaded.length > 0));
  output('published-packages', JSON.stringify(uploaded));
  summary('## Manual recovery (' + status + ')');
  for (const row of outcomes) summary('- `' + row.approvalSha + '` · ' + row.status);
  requireFact(!failed, 'Recovery incomplete. Inspect the separate approval outcomes.');
}
