import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyCandidate } from '../support/revision-candidate.js';

const cli = process.env.CONTRACTUAL_TEST_NATIVE_CLI;
const pin = process.env.CONTRACTUAL_TEST_NATIVE_SHA256;
const repository = 'acme/store';
const core = 'a'.repeat(40);
const read = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : '';
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

describe.skipIf(!process.env.CI && !cli && !pin)('PR check and optional comment', () => {
  let dir: string, cwd: string, base: string, head: string, merge: string, binary: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const run = (...args: string[]) => execFileSync(binary, args, { cwd, stdio: 'pipe' });
  const schema = (type: string, addNote = false) => writeFileSync(join(cwd, 'order.json'),
    JSON.stringify({ type: 'object', required: ['id'], properties: {
      id: { type }, ...(addNote ? { note: { type: 'string' } } : {}),
    } }));
  function save(message: string) {
    git('add', '-A');
    git('commit', '-qm', message);
    head = git('rev-parse', 'HEAD');
    if (git('branch', '--show-current') === 'main') git('update-ref', 'refs/remotes/origin/main', head);
    else merge = git('commit-tree', 'HEAD^{tree}', '-p', base, '-p', head, '-m', 'proposed merge');
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'contract-check-'));
    binary = join(dir, 'contractual');
    copyFileSync(verifyCandidate(cli ?? '', pin ?? ''), binary);
    cwd = join(dir, 'checkout');
    mkdirSync(cwd);
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    git('remote', 'add', 'origin', 'https://github.com/acme/store.git');
    schema('string');
    save('Existing order');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    run('project', 'init', '--path', 'order.json', '--name', 'orders', '--initial-version', '1.0.0', '--yes');
    save('Register Orders');
    run('changeset', 'apply', '--yes');
    save('Approve Orders');
    base = head;
    git('switch', '-qc', 'feature');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function breakingEdit() {
    schema('number');
    run('changeset', 'add', '--contract', 'orders', '--bump', 'major', '--message', 'Require numeric IDs');
    save('Break the ID type with a major changeset');
  }

  function action(name: 'check' | 'comment' | 'review', inputs: Record<string, string>,
                  { fork = false, attempt = '1' } = {}) {
    const temp = mkdtempSync(join(dir, 'step-'));
    const event = join(temp, 'event.json');
    writeFileSync(event, JSON.stringify({ number: 7, pull_request: {
      state: 'open', base: { ref: 'main', sha: base, repo: { full_name: repository } },
      head: { ref: 'feature', sha: head, repo: { full_name: fork ? 'guest/store' : repository } },
    } }));
    const result = spawnSync(process.execPath, ['--import', new URL('../support/review-github.mjs', import.meta.url).href,
      fileURLToPath(new URL('../../' + name + '/index.mjs', import.meta.url))], {
      cwd: name === 'comment' ? temp : cwd, encoding: 'utf8',
      env: { PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REPOSITORY: repository, GITHUB_EVENT_PATH: event, GITHUB_SHA: merge,
        GITHUB_WORKFLOW_REF: 'acme/store/.github/workflows/check.yml@refs/pull/7/merge',
        GITHUB_RUN_ID: '42', GITHUB_RUN_NUMBER: '17', GITHUB_RUN_ATTEMPT: attempt,
        GITHUB_ACTION_REF: 'test', GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_OUTPUT: join(temp, 'outputs'), GITHUB_STEP_SUMMARY: join(temp, 'summary'),
        ...Object.fromEntries(Object.entries({ 'core-sha': core, ...inputs }).map(([k, v]) => ['INPUT_' + k.toUpperCase(), v])),
      },
    });
    const outputs = Object.fromEntries(read(join(temp, 'outputs')).trim().split('\n').map(s => s.split('=')));
    return { status: result.status, log: result.stdout + result.stderr, summary: read(join(temp, 'summary')), outputs };
  }
  const checkInputs = () => ({ cli: binary, 'cli-sha256': pin! });
  const feedback = (outputs: Record<string, string>) => ({
    report: outputs['report-path'], 'report-sha256': outputs['report-sha256'],
    'github-token': 'writer', 'artifact-url': 'https://github.com/acme/store/actions/runs/42/artifacts/12',
  });

  it('preserves the existing two-phase review contract', () => {
    breakingEdit();
    const old = action('review', { ...checkInputs(), phase: 'analyze', report: join(dir, 'legacy.json') });
    expect(old.status, old.log).toBe(0);
    expect(JSON.parse(read(old.outputs['report-path']))).toMatchObject({ failed: true, hasPrBreaking: true });
    const final = action('review', { ...feedback(old.outputs), phase: 'feedback', 'github-token': '' });
    expect(final.status, final.log).toBe(1);
  });

  it('blocks a fork with a covered break without a token, comment or artifact upload', () => {
    breakingEdit();
    const check = action('check', { ...checkInputs(), 'contract-name': 'orders' }, { fork: true });
    expect(check.status, check.log).toBe(1);
    expect(check.outputs).toMatchObject({ 'source-sha': head, 'has-pr-breaking': 'true', 'has-breaking': 'true' });
    expect(check.outputs['declared-bump']).toBe('major');
    expect(check.outputs['report-sha256']).toBe(sha(check.outputs['report-path']));
    expect(check.outputs['report-path']).toMatch(/[/\\]report\.json$/);
    expect(check.summary).toContain('orders');
    expect(check.log).toContain('::error file=order.json');
    expect(read(join(dir, 'requests'))).toBe('');
    const comment = action('comment', feedback(check.outputs), { fork: true });
    expect(comment.status, comment.log).toBe(0);
    expect(read(join(dir, 'requests'))).toBe('');
  });

  it('permits a covered advisory break but still blocks missing intent for a compatible change', () => {
    schema('string', true);
    save('Add an optional note without intent');
    const missing = action('check', { ...checkInputs(), 'fail-on-breaking': 'false' });
    expect(missing.status, missing.log).toBe(1);
    expect(missing.outputs['has-pr-breaking']).toBe('false');
    expect(missing.summary).toMatch(/missing.*intent/i);
    breakingEdit();
    const advisory = action('check', { ...checkInputs(), 'fail-on-breaking': 'false' });
    expect(advisory.status, advisory.log).toBe(0);
    expect(advisory.outputs['has-pr-breaking']).toBe('true');
    expect(advisory.log).not.toContain('::error');
  });

  it('writes a failed verdict, then updates the same comment when the PR is repaired', () => {
    breakingEdit();
    const broken = action('check', checkInputs());
    expect(broken.status, broken.log).toBe(1);
    const first = action('comment', feedback(broken.outputs));
    expect(first.status, first.log).toBe(0);
    expect(first.outputs['comment-id']).toBe('91');
    expect(read(join(dir, 'comment.json'))).toMatch(/breaking/i);
    git('restore', '--source', base, '--staged', '--worktree', '.');
    schema('string', true);
    run('changeset', 'add', '--contract', 'orders', '--bump', 'minor', '--message', 'Add note');
    save('Keep string IDs');
    const fixed = action('check', checkInputs(), { attempt: '2' });
    expect(fixed.status, fixed.log).toBe(0);
    const second = action('comment', feedback(fixed.outputs), { attempt: '2' });
    expect(second.status, second.log).toBe(0);
    expect(second.outputs['comment-id']).toBe('91');
    expect(read(join(dir, 'comment.json'))).toContain(head.slice(0, 8));
    expect(read(join(dir, 'requests')).match(/^(POST|PATCH)/gm)).toEqual(['POST', 'PATCH']);
  });

  it('rejects stale or altered evidence before contacting GitHub', () => {
    breakingEdit();
    const result = action('check', checkInputs());
    expect(result.status, result.log).toBe(1);
    const inputs = feedback(result.outputs);
    expect(action('comment', inputs, { attempt: '2' }).status).toBe(2);
    expect(action('comment', { ...inputs, 'core-sha': 'b'.repeat(40) }).status).toBe(2);
    const other = JSON.parse(read(inputs.report));
    other.build.adapterDigest = 'f'.repeat(64);
    writeFileSync(inputs.report, JSON.stringify(other));
    expect(action('comment', { ...inputs, 'report-sha256': sha(inputs.report) }).status).toBe(2);
    writeFileSync(inputs.report, '{}');
    expect(action('comment', inputs).status).toBe(2);
    expect(read(join(dir, 'requests'))).toBe('');
  });

  it('reports incomplete comparisons as errors, never as compatible edits', () => {
    writeFileSync(join(cwd, 'order.json'), '{');
    save('Broken document');
    const failed = action('check', { ...checkInputs(), 'contract-name': 'orders' });
    expect(failed.status, failed.log).toBe(2);
    expect(failed.summary).toContain('Comparison incomplete');
    expect(failed.outputs['has-pr-breaking']).toBeUndefined();
    expect(failed.outputs['declared-bump']).toBeUndefined();
    expect(JSON.parse(read(failed.outputs['report-path'])).errors.length).toBeGreaterThan(0);
  });
});
