import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyCandidate } from '../support/revision-candidate.js';

const cli = process.env.CONTRACTUAL_TEST_NATIVE_CLI;
const pin = process.env.CONTRACTUAL_TEST_NATIVE_SHA256;
const read = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : '';
const api = `
  import { appendFileSync } from 'node:fs';
  globalThis.fetch = async (url, { method }) => {
    const path = new URL(url).pathname.slice('/repos/acme/store/'.length);
    appendFileSync(process.env.GITHUB_OUTPUT, method + ' ' + path + '\\n');
    if (method !== 'GET') return new Response(null, {status: 403});
    if (path === 'git/ref/heads/main') return Response.json({object: {sha: process.env.GITHUB_SHA}});
    if (path === 'git/ref/heads/contractual/version-contracts') return new Response(null, {status: 404});
    if (path === 'pulls' || path.endsWith('/pulls')) return Response.json([]);
    if (path === 'pulls/7') return Response.json({number: 7});
    if (path.startsWith('git/commits/')) return Response.json({tree: {sha: process.env.TREE}});
    throw new Error('Unexpected read');
  };
`;

describe.skipIf(!process.env.CI && !cli && !pin)('fixed versioning operations', () => {
  let dir: string, cwd: string, binary: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const run = (...args: string[]) => execFileSync(binary, args, { cwd, stdio: 'pipe' });
  function commit(message: string) {
    git('add', '-A');
    git('commit', '-qm', message);
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'version-paths-'));
    binary = join(dir, 'contractual');
    copyFileSync(verifyCandidate(cli ?? '', pin ?? ''), binary);
    cwd = join(dir, 'checkout');
    mkdirSync(cwd);
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    git('remote', 'add', 'origin', 'https://github.com/acme/store.git');
    writeFileSync(join(cwd, 'order.json'), '{"type":"object"}');
    commit('Existing order');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    run('project', 'init', '--path', 'order.json', '--name', 'orders', '--initial-version', '1.0.0', '--yes');
    commit('Register Orders');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function invoke(path: string, phase: string) {
    const event = join(dir, 'event');
    const sha = git('rev-parse', 'HEAD');
    const output = join(dir, path);
    writeFileSync(event, JSON.stringify({ repository: { full_name: 'acme/store', default_branch: 'main' }, after: sha }));
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(api),
      fileURLToPath(new URL('../../' + path + '/index.mjs', import.meta.url))], {
      cwd, encoding: 'utf8', env: {
        PATH: process.env.PATH, RUNNER_TEMP: dir, TREE: git('rev-parse', 'HEAD^{tree}'),
        GITHUB_REPOSITORY: 'acme/store', GITHUB_WORKSPACE: cwd, GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_EVENT_NAME: 'push', GITHUB_SHA: sha, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_PATH: event,
        GITHUB_RUN_ID: '12', GITHUB_RUN_ATTEMPT: '1', GITHUB_STEP_SUMMARY: join(dir, 'summary'),
        GITHUB_OUTPUT: output, INPUT_CLI: binary, 'INPUT_CLI-SHA256': pin, 'INPUT_CORE-SHA': 'a'.repeat(40),
        'INPUT_GITHUB-TOKEN': 'test', INPUT_PHASE: phase, 'INPUT_PR-NUMBER': '7', 'INPUT_PROPOSAL-SHA': 'b'.repeat(40),
      },
    });
    return { status: result.status, log: result.stderr, output: read(output) };
  }

  it('plans a new contract without writing even when a caller supplies a conflicting phase', () => {
    const result = invoke('plan', 'propose');
    expect(result.status, result.log).toBe(0);
    expect(result.output).toContain('pending=true');
    expect(result.output).not.toMatch(/^(POST|PATCH)/m);
    expect(git('status', '--porcelain')).toBe('');
  });

  it('distinguishes an empty plan from a pending plan without opening a PR', () => {
    run('changeset', 'apply', '--yes');
    commit('Approve Orders');
    const result = invoke('plan', 'propose');
    expect(result.status, result.log).toBe(0);
    expect(result.output).toContain('pending=false');
    expect(result.output).not.toMatch(/^(POST|PATCH)/m);
  });

  it('rejects a missing signed proposal without attempting a repair', () => {
    const result = invoke('verify', 'propose');
    expect(result.status).toBe(1);
    expect(result.output).toContain('GET pulls/7');
    expect(result.output).not.toMatch(/^(POST|PATCH)/m);
  });

  it('surfaces denied proposal writes and cannot silently fall back to planning', () => {
    const result = invoke('propose', 'plan');
    expect(result.status).toBe(1);
    expect(result.output).toContain('POST git/trees');
    expect(result.log).toContain('403');
  });
});
