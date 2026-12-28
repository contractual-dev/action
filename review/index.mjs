import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { groups, project, render, upsert } from './report.mjs';

const env = process.env;
const input = name => env['INPUT_' + name.toUpperCase()] || '';
const digest = data => createHash('sha256').update(data).digest('hex');
const output = (name, value) => appendFileSync(env.GITHUB_OUTPUT, name + '=' + value + '\n');
const escape = text => String(text).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

function outputs(report) {
  output('report-version', report.version);
  output('source-sha', report.sourceSha);
  output('changeset-created', false);
  if (report.hasChanges !== undefined) output('has-changes', report.hasChanges);
  if (report.hasPrBreaking !== undefined) output('has-pr-breaking', report.hasPrBreaking);
  if (report.hasBreaking !== undefined) output('has-breaking', report.hasBreaking);
}

async function main() {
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
  const path = input('report');
  assert(isAbsolute(path) && resolve(path).startsWith(resolve(env.RUNNER_TEMP) + sep));
  const core = input('core-sha');
  const policy = input('fail-on-breaking') || 'true';
  assert(['true', 'false'].includes(policy));
  const strict = policy === 'true';
  if (input('phase') === 'analyze') {
    const file = input('cli');
    assert(isAbsolute(file) && resolve(file).startsWith(resolve(env.RUNNER_TEMP) + sep));
    const sha256 = digest(readFileSync(file));
    assert.equal(sha256, input('cli-sha256'), 'CLI digest mismatch');
    const options = { encoding: 'utf8', timeout: 90000, maxBuffer: 16 * 1024 * 1024,
      env: { PATH: env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
      stdio: ['pipe', 'pipe', 'pipe'] };
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], options).trim(), event.headSha);
    const { headSha, baseSha, proposedMergeSha } = event;
    const inputJSON = JSON.stringify({ protocolVersion: 1, strict, repository, headSha, baseSha, proposedMergeSha });
    const raw = JSON.parse(execFileSync(file, ['action', 'check'], { ...options, input: inputJSON }));
    const mergeBase = raw.pr ? execFileSync('git', ['merge-base', '--all', baseSha, headSha], options).trim() : undefined;
    const build = { core, mergeBase, digest: sha256, version: execFileSync(file, ['--version'], options).trim(),
      action: env.GITHUB_ACTION_REF, adapterDigest: digest(readFileSync(new URL('./report.mjs', import.meta.url))) };
    const report = project(raw, event, build, strict);
    const bytes = JSON.stringify(report, null, 2) + '\n';
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    output('report-path', path);
    output('report-sha256', digest(bytes));
    outputs(report);
    console.log('Contractual evaluated ' + report.contracts.length + ' contracts at ' + event.headSha);
    return;
  }

  assert.equal(input('phase'), 'feedback');
  const bytes = readFileSync(path);
  assert.equal(digest(bytes), input('report-sha256'), 'Report changed during transfer');
  const report = JSON.parse(bytes);
  assert.equal(report.reportVersion, 1);
  assert.equal(report.build.core, core);
  assert.equal(report.strict, strict);
  assert.equal(report.sourceSha, event.headSha);
  assert.equal(report.version, '1');
  assert.equal(report.mode, 'pr-check');
  for (const key of Object.keys(event)) assert.equal(report[key], event[key], 'Report belongs to another event');
  const artifact = input('artifact-url');
  const prefix = 'https://github.com/' + repository + '/actions/runs/' + event.runId + '/artifacts/';
  assert(artifact.startsWith(prefix) && /^\d+$/.test(artifact.slice(prefix.length)));
  const token = input('github-token');
  if (pr.head.repo.full_name === repository && token) {
    const api = async (endpoint, method = 'GET', data) => {
      const response = await fetch('https://api.github.com/repos/' + repository + '/' + endpoint, {
        method, redirect: 'error', signal: AbortSignal.timeout(20000),
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
        body: data ? JSON.stringify(data) : undefined,
      });
      if (response.status === 404 && method === 'GET' && endpoint.startsWith('git/ref/heads/')) return null;
      if (!response.ok) throw new Error('GitHub HTTP ' + response.status);
      return response.json();
    };
    const id = await upsert(report, artifact, api, { base: pr.base.ref, head: pr.head.ref });
    if (id !== null) {
      assert(Number.isSafeInteger(id));
      console.log('Contractual review comment ' + id);
      output('comment-id', id);
    }
  }
  outputs(report);
  appendFileSync(env.GITHUB_STEP_SUMMARY, render(report, artifact) + '\n');
  console.log('has-pr-breaking=' + report.hasPrBreaking + ' has-breaking=' + report.hasBreaking);
  for (const annotation of groups(report)) {
    console.log('::error file=' + annotation.file + ',line=' + annotation.line +
      ',title=Breaking contract change::' + escape(annotation.message));
  }
  if (report.failed) {
    console.log(report.errors.length ? 'Comparison incomplete.' :
      report.hasPrBreaking && strict ? 'Strict PR compatibility failed.' : 'Changeset coverage failed.');
    process.exitCode = 1;
  }
}

main().catch(error => {
  // Do not expose raw CLI output or event data through annotation commands.
  const reason = /^GitHub HTTP \d+$/.test(error.message) ? error.message :
    error.code === 'ERR_ASSERTION' ? 'invalid or stale evidence' : 'candidate execution failed';
  console.error('Contractual ' + input('phase') + ' failed (' + reason + ').');
  process.exitCode = 2;
});
