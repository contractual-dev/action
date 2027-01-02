import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { isAbsolute, join, sep } from 'node:path';
import {
  apply, branch, digest, expectedTree, git, gitEnv, landed, render,
  Rejected, requireFact, scheduledCommits, validate,
} from './proposal.mjs';

const env = process.env;
const input = name => env['INPUT_' + name.toUpperCase()] || '';
const output = (name, value) => appendFileSync(env.GITHUB_OUTPUT, name + '=' + value + '\n');
const summary = line => appendFileSync(env.GITHUB_STEP_SUMMARY, line + '\n');
const sha = /^[0-9a-f]{40}$/;

async function main(phase) {
  const repository = env.GITHUB_REPOSITORY;
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const token = input('github-token');
  const target = event.repository.default_branch;
  requireFact(repository === event.repository.full_name && /^[\w.-]+\/[\w.-]+$/.test(repository) &&
    env.GITHUB_SERVER_URL === 'https://github.com' && token &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(target), 'Unexpected repository or default branch');
  const context = { repository, phase, target };
  if (phase === 'verify' && env.GITHUB_EVENT_NAME === 'pull_request') {
    const pr = event.pull_request;
    requireFact(env.GITHUB_EVENT_NAME === 'pull_request' && pr?.state === 'open' &&
      pr.base?.repo?.full_name === repository && pr.head?.repo?.full_name === repository &&
      pr.base.ref === target && pr.head.ref === branch && sha.test(pr.head.sha) &&
      Number.isSafeInteger(pr.number) && pr.number > 0, 'Only the same-repository proposal PR can be verified');
    Object.assign(context, { number: pr.number, baseSha: pr.base.sha, headSha: pr.head.sha });
  } else {
    requireFact(['plan', 'propose', 'verify'].includes(phase) && ['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME) &&
      env.GITHUB_REF === 'refs/heads/' + target && (env.GITHUB_EVENT_NAME !== 'push' ||
        (event.after === env.GITHUB_SHA && !event.deleted && !event.forced)), 'Expected a trusted default branch event');
    context.baseSha = env.GITHUB_SHA;
    if (phase === 'verify') {
      const number = Number(input('pr-number'));
      const headSha = input('proposal-sha');
      requireFact(Number.isSafeInteger(number) && number > 0 && String(number) === input('pr-number') &&
        sha.test(headSha), 'Pin both the proposal number and commit for a default branch verification');
      Object.assign(context, { number, headSha });
    }
  }
  const { baseSha } = context;
  requireFact(sha.test(baseSha) && sha.test(input('core-sha')), 'Invalid base or CLI identity');
  context.isAncestor = commit => git(['merge-base', commit, baseSha]) === commit;
  const api = async (path, method = 'GET', data, optional = false) => {
    requireFact(method === 'GET' || phase === 'propose', 'Writes forbidden in this phase');
    const res = await fetch('https://api.github.com/repos/' + repository + '/' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
    });
    if (optional && res.status === 404) return null;
    if (!res.ok) {
      const operation = method + ' ' + path.split('?')[0];
      if (path === 'pulls' && method === 'POST' && [403, 422].includes(res.status)) {
        throw new Rejected('GitHub declined PR creation (HTTP ' + res.status +
          '). Inspect the prepared branch and Actions PR permissions before retrying.');
      }
      throw new Rejected('GitHub HTTP ' + res.status + ' on ' + operation);
    }
    return res.json();
  };

  const runId = Number(env.GITHUB_RUN_ID);
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  requireFact([runId, attempt].every(n => Number.isSafeInteger(n) && n > 0), 'Invalid workflow identity');
  const temp = realpathSync(env.RUNNER_TEMP);
  const checkout = realpathSync(env.GITHUB_WORKSPACE);
  requireFact(temp !== checkout && !temp.startsWith(checkout + sep) && !/[\r\n]/.test(temp),
    'Store the proposal evidence outside the working tree');
  const file = realpathSync(input('cli'));
  requireFact(isAbsolute(input('cli')) && file.startsWith(realpathSync(env.RUNNER_TEMP) + sep) &&
    !file.startsWith(realpathSync(env.GITHUB_WORKSPACE) + sep) && statSync(file).isFile(),
    'Use a trusted CLI outside the working tree');
  const cliDigest = digest(readFileSync(file));
  requireFact(cliDigest === input('cli-sha256'), 'CLI digest mismatch');
  context.needsPR = commit => git(['rev-list', '--parents', '-1', commit]).split(' ').length > 2;
  const associations = await landed(api, context, scheduledCommits(baseSha));
  const request = { protocolVersion: 1, repository, baseSha, associations };
  let plan;
  try {
    plan = JSON.parse(execFileSync(file, ['action', 'proposal'], {
      input: JSON.stringify(request), env: gitEnv, timeout: 90000, maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    }));
  } catch {
    throw new Rejected('Trusted CLI did not produce a valid proposal for the pinned base');
  }
  const files = validate(plan, request);
  const tree = files.length ? expectedTree(baseSha, files) : null;
  console.log('Verified CLI ' + input('core-sha') + ' sha256=' + cliDigest);
  console.log('Verified ' + associations.length + ' merged source PRs at ' + baseSha);
  console.log('Proposed tree ' + (tree || 'unchanged') + ' with ' + files.length + ' edits');
  summary(files.length ? render(plan) : '## Version Contracts\n\nNo pending contracts.');
  summary('\nMode ' + phase + ' · CLI commit ' + input('core-sha') + ' · SHA-256 ' + cliDigest);
  output('branch', branch);
  const result = await apply(api, context, plan, files, tree);
  const path = join(temp, 'contractual-proposal-' + randomUUID() + '.json');
  const report = {
    version: '1', mode: 'release', phase, repository, runId, attempt, sourceSha: baseSha,
    tree, changed: result.changed, proposalSha: result.tip,
    links: result.number ? { versionPR: 'https://github.com/' + repository + '/pull/' + result.number } : {},
    contracts: plan.contracts.map(({ name, prior, next }) => ({ name, prior, next })),
  };
  writeFileSync(path, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  output('report-path', path);
  if (phase === 'plan') output('pending', files.length > 0);
  output('report-version', report.version);
  output('source-sha', report.sourceSha);
  output('changed', result.changed);
  console.log('Proposal changed=' + result.changed);
  if (result.number) {
    const url = report.links.versionPR;
    output('version-pr-url', url);
    output('pr-number', result.number);
    output('pr-url', url);
    output('proposal-sha', result.tip);
    console.log('Version Contracts #' + result.number + ' at ' + result.tip);
    summary('\n[Version Contracts #' + result.number + '](' + url + ') · ' + result.tip);
  }
}

export async function run(phase) {
  try {
    await main(phase);
  } catch (error) {
    // Never disclose source documents, tokens, raw API bodies or subprocess output.
    console.error('Version Contracts failed. ' + (error instanceof Rejected ? error.message : 'Could not verify candidate evidence'));
    process.exitCode = 1;
  }
}
