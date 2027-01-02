import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';

export const env = process.env;
export const input = name => env['INPUT_' + name.toUpperCase()] || '';
export const digest = data => createHash('sha256').update(data).digest('hex');
export const output = (name, value) => appendFileSync(env.GITHUB_OUTPUT, name + '=' + value + '\n');

// A writer and a check must agree on the implementation of the report they exchange.
export function adapterDigest() {
  const files = ['../check/index.mjs', '../comment/index.mjs', 'context.mjs',
    'analyze.mjs', 'verdict.mjs', 'feedback.mjs', 'report.mjs'];
  return digest(JSON.stringify(files.map(file => [file, digest(readFileSync(new URL(file, import.meta.url)))])));
}

export function outputs(report) {
  output('report-version', report.version);
  output('source-sha', report.sourceSha);
  output('changeset-created', false);
  if (report.hasChanges !== undefined) output('has-changes', report.hasChanges);
  if (report.hasPrBreaking !== undefined) output('has-pr-breaking', report.hasPrBreaking);
  if (report.hasBreaking !== undefined) output('has-breaking', report.hasBreaking);
  const name = input('contract-name');
  if (name && !report.errors.length) {
    const contract = report.contracts.find(row => row.name === name);
    assert(contract, 'Unknown named contract');
    assert(['none', 'patch', 'minor', 'major', 'initial'].includes(contract.requested));
    output('declared-bump', contract.requested);
  }
}

export function temporary(path) {
  assert(isAbsolute(path) && resolve(path).startsWith(resolve(env.RUNNER_TEMP) + sep));
  return path;
}

export function strictPolicy() {
  const policy = input('fail-on-breaking') || 'true';
  assert(['true', 'false'].includes(policy));
  return policy === 'true';
}

function context() {
  assert.equal(env.GITHUB_EVENT_NAME, 'pull_request');
  const { pull_request: pr, number } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const repository = env.GITHUB_REPOSITORY;
  assert.equal(pr.base.repo.full_name, repository);
  assert.equal(env.GITHUB_SERVER_URL, 'https://github.com');
  // Hash the workflow path without the changing ref. A renamed workflow
  // cannot treat its run numbers as comparable to those of another writer.
  const ref = env.GITHUB_WORKFLOW_REF;
  assert(ref?.startsWith(repository + '/.github/workflows/') && ref.includes('@refs/'));
  const event = {
    workflow: digest(ref.slice(0, ref.indexOf('@refs/'))), runNumber: env.GITHUB_RUN_NUMBER,
    repository, number, headSha: pr.head.sha, baseSha: pr.base.sha, proposedMergeSha: env.GITHUB_SHA,
    runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT,
  };
  for (const id of [event.runNumber, event.runId, event.attempt]) assert.match(id, /^[1-9]\d{0,19}$/);
  assert(Number.isSafeInteger(number) && number > 0);
  const core = input('core-sha');
  assert.match(core, /^[a-f0-9]{40}$/);
  return { event, pr, core };
}

export async function run(name, task) {
  try {
    await task(context());
  } catch (error) {
    // Do not expose raw CLI output or event data through annotation commands.
    const reason = /^GitHub HTTP \d+$/.test(error.message) ? error.message :
      error.code === 'ERR_ASSERTION' ? 'invalid or stale evidence' : 'candidate execution failed';
    console.error('Contractual ' + name + ' failed (' + reason + ').');
    process.exitCode = 2;
  }
}
