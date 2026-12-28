import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'vitest';
import { branch, digest, git, message } from '../proposal/proposal.mjs';
import { trustedEvent } from '../publish/publish.mjs';
import { manualRecovery, recover } from '../publish/recovery.mjs';

const repository = 'org/contracts';
const repo = { full_name: repository, default_branch: 'main' };
const bot = { id: 41898282, type: 'Bot', login: 'github-actions[bot]' };
const inputs = { 'all-pending': 'true' };
const event = { repository: repo, inputs };
const input = (values: Record<string, string>) => (key: string) => values[key] || '';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(states: string[]) {
  const temp = mkdtempSync(join(tmpdir(), 'recovery-'));
  dirs.push(temp);
  const workspace = join(temp, 'checkout');
  mkdirSync(workspace);
  const run = (args: string[]) => git(args, { cwd: workspace });
  run(['init', '-q', '--template=', '-b', 'main']);
  run(['config', 'user.name', 'Fixture']);
  run(['config', 'user.email', 'fixture@example.invalid']);
  run(['commit', '--allow-empty', '-qm', 'first parent']);
  mkdirSync(join(workspace, '.contractual'));
  const responses = new Map<string, any>([['', repo]]);
  const shas: string[] = [];
  for (const [index, state] of states.entries()) {
    const base = run(['rev-parse', 'HEAD']);
    const number = index + 1;
    const member = { name: 'payments', version: '1.0.' + index, digest: digest(String(index)),
      ...(state !== 'git-only' && { npm: { name: '@org/payments' } }) };
    const record = { producer: repository, words: 'clear-amber-lake', contracts: [member] };
    run(['switch', '-qC', branch]);
    writeFileSync(join(workspace, '.contractual/release.json'), JSON.stringify(record));
    run(['add', '.contractual/release.json']);
    run(['commit', '-qm', 'proposal ' + number]);
    const head = run(['rev-parse', 'HEAD']);
    const tree = run(['rev-parse', 'HEAD^{tree}']);
    run(['switch', '-q', 'main']);
    run(['merge', '-q', '--no-ff', '-m', 'approved', branch]);
    const sha = run(['rev-parse', 'HEAD']);
    shas.push(sha);
    const pr = { number, merged: true, state: 'closed', merged_at: '2026-01-01', merge_commit_sha: sha,
      title: 'Version Contracts', user: bot, body: 'Approved ' + number, base: { repo, ref: 'main' },
      head: { repo, sha: head, ref: branch } };
    responses.set('pulls/' + number, pr);
    responses.set('commits/' + sha + '/pulls?per_page=100', [pr]);
    responses.set('commits/' + head, {
      sha: head, parents: [{ sha: base }], author: bot, committer: bot, commit: {
        message: message(base, tree, pr.body), tree: { sha: tree },
        verification: { verified: state !== 'unsigned', reason: 'valid' },
      },
    });
    if (state === 'tagged') {
      const id = sha.slice(0, 7) + '-' + record.words;
      run(['tag', id, sha]);
      responses.set('git/ref/tags/' + id, { ref: 'refs/tags/' + id, object: { type: 'commit', sha } });
    }
  }
  run(['commit', '--allow-empty', '-qm', 'workflow repair']);
  const tip = run(['rev-parse', 'HEAD']);
  responses.set('git/ref/heads/main', { object: { sha: tip } });
  const env = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_REPOSITORY: repository, GITHUB_SHA: tip, GITHUB_REF: 'refs/heads/main',
    GITHUB_RUN_ID: '8', GITHUB_RUN_ATTEMPT: '2', RUNNER_TEMP: temp, GITHUB_WORKSPACE: workspace };
  const context = trustedEvent(env, event, '');
  const outputs: Record<string, string> = {};
  const lines: string[] = [];
  const cli = join(temp, 'fixture');
  const log = join(temp, 'cli-calls');
  writeFileSync(log, '');
  const source = [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const req = JSON.parse(fs.readFileSync(0));",
    "const read = (...args) => require('node:child_process').execFileSync('git', args, {encoding:'utf8'}).trim();",
    "if (read('rev-parse','HEAD') !== req.approvalSha || req.initial || fs.existsSync('.contractual')) process.exit(2);",
    "const record = JSON.parse(read('show','HEAD:.contractual/release.json'));",
    "const member = record.contracts[0];",
    'const state = ' + JSON.stringify(states) + "[Number(member.version.slice(4))];",
    "if (Boolean(req.groupTag) !== (state === 'tagged')) process.exit(2);",
    "fs.appendFileSync(" + JSON.stringify(log) + ", state + (req.readOnly ? ':read' : ':publish') + '\\n');",
    "const verified = state === 'complete' || !req.readOnly && state !== 'timeout';",
    "const status = verified ? 'verified' : state === 'denied' ? 'denied' : req.readOnly ? 'pending' : 'unresolved';",
    "const receipts = [{contract:member.name, version:member.version, package:member.npm.name, digest:member.digest,",
    "  verified, status, attempted:!req.readOnly, uploaded:verified && !req.readOnly}];",
    "process.stdout.write(JSON.stringify({ protocolVersion:1, repository:req.repository, approvalSha:req.approvalSha,",
    "  releaseId:req.approvalSha.slice(0,7)+'-'+record.words, receipts }));",
    "if (!verified) { console.error('publication-incomplete'); process.exitCode=1; }",
  ].join('\n');
  writeFileSync(cli, source, { mode: 0o700 });
  const params = { env, event, context, input: input(inputs),
    options: { temp, workspace, cli, expected: digest(source), core: tip, token: 'fixture-token' },
    api: async (path: string) => {
      assert.ok(responses.has(path), 'Unexpected route ' + path);
      return responses.get(path);
    },
    output: (key: string, value: string) => { outputs[key] = value; },
    summary: (line: string) => { lines.push(line); },
  };
  return { params, outputs, lines, responses, shas, calls: () => readFileSync(log, 'utf8').trim().split('\n'),
    result: () => JSON.parse(readFileSync(outputs['recovery-report-path'], 'utf8')),
    assertClean() {
      assert.equal(run(['rev-parse', 'HEAD']), tip);
      assert.equal(run(['worktree', 'list']).split('\n').length, 1);
      assert.equal(run(['status', '--porcelain']), '');
      assert.ok(!readdirSync(temp).some(item => item.startsWith('contractual-history-')));
    } };
}

describe('Explicit manual recovery', () => {
  it('blocks pushes, missing dispatch consent, conflicting selectors and first publication grants', () => {
    const env = { GITHUB_EVENT_NAME: 'workflow_dispatch' };
    assert.equal(manualRecovery(env, event, input({})), false);
    assert.equal(manualRecovery(env, event, input(inputs)), true);
    assert.throws(() => manualRecovery({ GITHUB_EVENT_NAME: 'push' }, event, input(inputs)));
    assert.throws(() => manualRecovery(env, { inputs: {} }, input(inputs)));
    for (const key of ['initial-package', 'group-tag', 'approval-sha', 'release-id', 'verify-only']) {
      assert.throws(() => manualRecovery(env, event, input({ ...inputs, [key]: 'true' })));
    }
  });

  it('visits historical approvals at their exact detached HEAD and skips completed and Git-only groups', async () => {
    const f = setup(['git-only', 'complete', 'pending', 'tagged']);
    await recover(f.params);
    assert.deepEqual(f.calls(), ['complete:read', 'pending:read', 'pending:publish', 'tagged:read', 'tagged:publish']);
    const report = f.result();
    assert.deepEqual(report.outcomes.map((r: any) => r.approvalSha), f.shas);
    assert.deepEqual(report.outcomes.map((r: any) => r.status), ['git-only', 'already-verified', 'recovered', 'recovered']);
    assert.equal(f.outputs['publish-status'], 'complete');
    assert.equal(JSON.parse(f.outputs['published-packages']).length, 2);
    assert.equal(f.outputs['report-sha256'], undefined);
    assert.equal(f.outputs['recovery-report-sha256'], digest(readFileSync(f.outputs['recovery-report-path'])));
    f.assertClean();
  });

  it('reports failures independently without trusting unverified history, denied reads or attempted uploads', async () => {
    const f = setup(['unsigned', 'denied', 'timeout', 'pending']);
    await assert.rejects(recover(f.params), /Recovery incomplete/);
    assert.deepEqual(f.calls(), ['denied:read', 'timeout:read', 'timeout:publish', 'pending:read', 'pending:publish']);
    assert.deepEqual(f.result().outcomes.map((r: any) => r.status), ['blocked', 'incomplete', 'incomplete', 'recovered']);
    assert.equal(f.outputs['publish-status'], 'partial');
    assert.deepEqual(JSON.parse(f.outputs['published-packages']), [{ name: '@org/payments', version: '1.0.3' }]);
    assert.doesNotMatch(JSON.stringify([f.outputs, f.lines, f.result()]), /fixture-token/);
    f.assertClean();
  });

  it('stops a pending upload when the trusted branch moves after readback', async () => {
    const f = setup(['pending']);
    const api = f.params.api;
    let heads = 0;
    f.params.api = async (path: string) => {
      if (path === 'git/ref/heads/main' && ++heads === 4) return { object: { sha: 'd'.repeat(40) } };
      return api(path);
    };
    await assert.rejects(recover(f.params), /Recovery incomplete/);
    assert.deepEqual(f.calls(), ['pending:read']);
    assert.equal(f.result().outcomes[0].status, 'blocked');
    assert.equal(f.outputs['published'], 'false');
    f.assertClean();
  });

  it('refuses a stale workflow dispatch before registry access', async () => {
    const f = setup(['pending']);
    f.responses.get('git/ref/heads/main').object.sha = 'b'.repeat(40);
    await assert.rejects(recover(f.params), /default branch changed/);
    assert.equal(f.outputs['published'], undefined);
    f.assertClean();
  });
});
