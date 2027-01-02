import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, env, input, output, temporary } from '../review/context.mjs';

try {
  const cli = temporary(input('cli'));
  assert.equal(digest(readFileSync(cli)), input('cli-sha256'), 'CLI digest mismatch');
  const name = input('contract-name');
  assert.match(name, /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'Invalid contract name');
  const commit = input('commit');
  assert.match(commit, /^[a-f0-9]{40}$/, 'Expected full approval commit SHA');

  const options = {
    timeout: 90000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      PATH: env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    },
  };
  assert.equal(execFileSync('git', ['rev-parse', '--is-shallow-repository'], options).toString().trim(), 'false');
  assert(execFileSync('git', ['remote', 'get-url', 'origin'], options).toString().trim());

  const result = spawnSync(cli, ['contract', 'approved', name, '--commit', commit], options);
  assert(!result.error && result.status === 0 && !result.signal, 'Approved lookup failed');
  assert.equal(result.stderr.length, 0, 'Unexpected CLI diagnostics');
  assert(result.stdout.length > 0, 'Approved lookup returned no payload');

  const path = join(mkdtempSync(join(env.RUNNER_TEMP, 'contractual-approved-')), 'contract');
  writeFileSync(path, result.stdout, { flag: 'wx', mode: 0o600 });
  output('path', path);
  output('sha256', digest(result.stdout));
  console.log('Wrote ' + result.stdout.length + ' approved contract bytes.');
} catch {
  console.error('Contractual approved lookup failed. Check the CLI, full Git history, origin and approval commit.');
  process.exitCode = 2;
}
