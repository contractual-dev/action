import { appendFileSync, readFileSync } from 'node:fs';
import { Rejected, requireFact } from '../proposal/proposal.mjs';
import { confirmSelection, emitEvidence, workflowRun } from './evidence.mjs';
import { manualRecovery, recover } from './recovery.mjs';
import { approval, invoke, trustedEvent, validateReport } from './publish.mjs';

const env = process.env;
const input = key => env['INPUT_' + key.toUpperCase()] || '';
const output = (key, value) => appendFileSync(env.GITHUB_OUTPUT, key + '=' + value + '\n');
const summary = line => appendFileSync(env.GITHUB_STEP_SUMMARY, line + '\n');

async function main() {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const context = trustedEvent(env, event, input('approval-sha'), input('verify-only') || 'false', input('group-tag'));
  const token = input('github-token');
  requireFact(token, 'Supply a scoped workflow token');
  const api = async path => {
    const res = await fetch('https://api.github.com/repos/' + context.repository + (path && '/' + path), {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
      redirect: 'error', signal: AbortSignal.timeout(30000),
    });
    requireFact(res.ok, 'GitHub could not confirm approval (HTTP ' + res.status + ')');
    return res.json();
  };
  const core = input('core-sha');
  const options = { cli: input('cli'), expected: input('cli-sha256'), core, token,
    initial: input('initial-package'), temp: env.RUNNER_TEMP, workspace: env.GITHUB_WORKSPACE };
  if (manualRecovery(env, event, input)) {
    return recover({ env, event, input, context, api, options, output, summary });
  }
  const plan = await approval(api, context);
  if (!plan) {
    output('status', 'skipped');
    summary('No approval record changed on this push.');
    return;
  }
  await confirmSelection(context, plan, input('release-id'), input('approval-sha'));
  const evidence = workflowRun(env, context);
  let validated;
  try {
    const result = invoke(plan, options);
    validated = validateReport(result, plan);
  } catch (error) {
    if (error instanceof Rejected && error.incomplete) {
      emitEvidence(evidence, plan.number, error.incomplete, output, summary, token);
    }
    throw error;
  }
  emitEvidence(evidence, plan.number, validated, output, summary, token);
  summary('\nCLI commit ' + core + ' · SHA-256 ' + input('cli-sha256'));
}

main().catch(error => {
  console.error('Contract publication failed. ' + (error instanceof Rejected ? error.message : 'Could not verify approval'));
  process.exitCode = 1;
});
