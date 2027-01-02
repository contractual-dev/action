import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { adapterDigest, digest, env, input, output, outputs, strictPolicy, temporary } from './context.mjs';
import { project } from './report.mjs';

export function analyze({ event, core }, path) {
  const { repository } = event;
  const strict = strictPolicy();
  const file = temporary(input('cli'));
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
    action: env.GITHUB_ACTION_REF, adapterDigest: adapterDigest() };
  const report = project(raw, event, build, strict);
  const bytes = JSON.stringify(report, null, 2) + '\n';
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
  output('report-path', path);
  output('report-sha256', digest(bytes));
  outputs(report);
  console.log('Contractual evaluated ' + report.contracts.length + ' contracts at ' + event.headSha);
  return report;
}
