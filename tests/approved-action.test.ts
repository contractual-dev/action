import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const action = fileURLToPath(new URL('../approved/index.mjs', import.meta.url));
const revision = 'a'.repeat(40);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

describe('approved contract Action', () => {
  let dir: string, cwd: string, cli: string, output: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'contractual-approved-test-'));
    cwd = join(dir, 'repo');
    mkdirSync(cwd);
    output = join(dir, 'outputs');
    execFileSync('git', ['init', '-q', cwd]);
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/store.git'], { cwd });
    cli = join(dir, 'contractual');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function candidate(body: string) {
    writeFileSync(cli, '#!/usr/bin/env node\n' + body + '\n');
    chmodSync(cli, 0o700);
    return digest(readFileSync(cli));
  }

  function run(sha256: string, overrides: Record<string, string> = {}) {
    const result = spawnSync(process.execPath, [action], { cwd, encoding: 'utf8', env: {
      PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_OUTPUT: output,
      INPUT_CLI: cli, 'INPUT_CLI-SHA256': sha256,
      'INPUT_CONTRACT-NAME': 'orders', INPUT_COMMIT: revision, ...overrides,
    } });
    const values = Object.fromEntries(((existsSync(output) ? readFileSync(output, 'utf8') : '').trim().split('\n')
      .filter(Boolean).map(line => line.split('='))));
    return { result, values };
  }

  it('writes exact opaque stdout bytes and returns their digest', () => {
    const bytes = Buffer.from([0, 255, 10, 13, 123, 125]);
    const sha256 = candidate('if (process.argv.slice(2).join(" ") !== "contract approved orders --commit ' +
      revision + '") process.exit(4); process.stdout.write(Buffer.from([0,255,10,13,123,125]));');
    const { result, values } = run(sha256);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(values.path)).toEqual(bytes);
    expect(values.sha256).toBe(digest(bytes));
  });

  it.each([
    ['nonzero status', 'process.stdout.write("partial"); process.exit(3);'],
    ['stderr on success', 'process.stderr.write("unexpected"); process.stdout.write("payload");'],
    ['empty success', 'process.exit(0);'],
  ])('does not publish a file for %s', (_case, body) => {
    const { result, values } = run(candidate(body));
    expect(result.status).toBe(2);
    expect(values.path).toBeUndefined();
  });

  it('rejects an unverified CLI and abbreviated commit before execution', () => {
    const sha256 = candidate('process.stdout.write("payload");');
    expect(run('0'.repeat(64)).result.status).toBe(2);
    const { result, values } = run(sha256, { INPUT_COMMIT: revision.slice(0, 8) });
    expect(result.status).toBe(2);
    expect(values.path).toBeUndefined();
  });
});
