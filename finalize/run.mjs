import { appendFileSync, readFileSync } from 'node:fs';
import { git, Rejected, requireFact } from '../proposal/proposal.mjs';
import { confirmSelection, workflowRun } from '../publish/evidence.mjs';
import { approval, trustedEvent } from '../publish/publish.mjs';
import { applyEffects } from './effects.mjs';
import { github } from './github.mjs';
import { features, readReport, recheck } from './handoff.mjs';

const env = process.env;
const input = key => env['INPUT_' + key.toUpperCase()] || '';
const output = (key, value) => appendFileSync(env.GITHUB_OUTPUT, key + '=' + value + '\n');

async function main(operation) {
  const enabled = features(input, operation);
  if (!enabled.release && !enabled.comments) return output('status', 'skipped');
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const context = trustedEvent(env, event, input('approval-sha'), 'true', input('group-tag'));
  const api = github(context.repository, input('github-token'));
  const plan = await approval(api, context);
  const releaseId = input('release-id');
  requireFact(releaseId, 'Specify the approved release ID');
  await confirmSelection(context, plan, releaseId, input('approval-sha'));
  const run = { ...workflowRun(env, context).run, releaseId };
  const temp = env.RUNNER_TEMP;
  const workspace = env.GITHUB_WORKSPACE;
  const report = readReport({ path: input('report'), expected: input('report-sha256'), temp, workspace }, run, plan);
  const archives = recheck(plan, report, enabled, { temp, workspace, token: input('packages-token'),
    cli: input('cli'), core: input('core-sha'), expected: input('cli-sha256') });
  if (enabled.release) {
    // UTC commit date is immutable. The runner clock and retries cannot change the title.
    const stamp = git(['show', '-s', '--no-show-signature', '--format=%ct', run.approvalSha]);
    requireFact(/^\d+$/.test(stamp), 'Missing approval timestamp');
    plan.approvalDate = new Date(Number(stamp) * 1000).toISOString().slice(0, 10);
  }
  const result = await applyEffects(api, plan, run, report, archives, enabled);
  output('feedback', JSON.stringify(result.feedback));
  output('release-url', result.release?.url || '');
  output('attachments-verified', result.release?.available || 0);
  output('status', result.feedback.length ? 'feedback-incomplete' : 'complete');
  appendFileSync(env.GITHUB_STEP_SUMMARY, [
    '## GitHub finalization ' + releaseId, '',
    'Verified downloads in this run: ' + (result.release?.available || 0),
    'Comment issues: ' + result.feedback.length,
    ...(result.release?.immutable ? ['Release is immutable. No edits or uploads attempted.'] : []), '',
  ].join('\n'));
}

export async function finalize(operation) {
  try {
    await main(operation);
  } catch (error) {
    console.error('GitHub finalization failed. ' + (error instanceof Rejected ? error.message : 'Could not confirm safe delivery.'));
    process.exitCode = 1;
  }
}
