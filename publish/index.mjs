import { appendFileSync, readFileSync } from 'node:fs';
import { Rejected, requireFact } from '../proposal/proposal.mjs';
import { approval, invoke, trustedEvent, validateReport } from './publish.mjs';

const env = process.env;
const input = key => env['INPUT_' + key.toUpperCase()] || '';
const output = (key, value) => appendFileSync(env.GITHUB_OUTPUT, key + '=' + value + '\n');
const summary = line => appendFileSync(env.GITHUB_STEP_SUMMARY, line + '\n');

async function main() {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const context = trustedEvent(env, event, input('approval-sha'), input('verify-only') || 'false');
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
  const plan = await approval(api, context);
  if (!plan) {
    output('status', 'skipped');
    summary('No approval record changed on this push.');
    return;
  }
  const core = input('core-sha');
  const result = invoke(plan, { cli: input('cli'), expected: input('cli-sha256'), core, token,
    initial: input('initial-package'), temp: env.RUNNER_TEMP, workspace: env.GITHUB_WORKSPACE });
  const { releaseId, receipts } = validateReport(result, plan);
  const { approvalSha, repository } = context;
  summary('## Verified GitHub Packages\n');
  summary('Version Contracts [#' + plan.number + '](https://github.com/' + repository + '/pull/' +
    plan.number + ') · ' + approvalSha + ' · ' + releaseId + '\n');
  for (const receipt of receipts) {
    const outcome = receipt.uploaded ? 'uploaded and verified' :
      receipt.attempted ? 'verified after an uncertain upload' : 'already present and verified';
    summary('- `' + receipt.package + '@' + receipt.version + '` · ' + outcome + ' · SHA-256 `' + receipt.digest + '`');
  }
  summary('\nCLI commit ' + core + ' · SHA-256 ' + input('cli-sha256'));
  output('pr-number', plan.number);
  output('approval-sha', approvalSha);
  output('release-id', releaseId);
  output('receipts', JSON.stringify(receipts));
  output('status', 'verified');
}

main().catch(error => {
  console.error('Contract publication failed. ' + (error instanceof Rejected ? error.message : 'Could not verify approval'));
  process.exitCode = 1;
});
