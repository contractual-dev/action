import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'vitest';
import { branch, digest, git, message } from '../proposal/proposal.mjs';
import { approval, invoke, trustedEvent, validateReport } from '../publish/publish.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const repository = 'org/contracts';
const bot = { id: 41898282, type: 'Bot', login: 'github-actions[bot]' };
const sha = '1'.repeat(40);
const env = {
  GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: repository,
  GITHUB_EVENT_NAME: 'push', GITHUB_SHA: sha, GITHUB_REF: 'refs/heads/main',
};
const repo = { full_name: repository, default_branch: 'main' };
const event = { repository: repo, after: sha, before: '2'.repeat(40) };
const member = { contract: 'payments', package: '@org/payments', digest: 'a'.repeat(64), version: '3.0.0' };
const grant = '@org/payments@3.0.0';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'contracts-'));
  dirs.push(dir);
  const workspace = join(dir, 'checkout');
  mkdirSync(workspace);
  const run = (args: string[]) => git(args, { cwd: workspace });
  run(['init', '-q', '-b', 'main', '--template=']);
  run(['config', 'user.name', 'Fixture']);
  run(['config', 'user.email', 'fixture@example.invalid']);
  const commit = () => {
    run(['add', '-A']);
    run(['commit', '--allow-empty', '-qm', 'fixture']);
    return run(['rev-parse', 'HEAD']);
  };
  const baseSha = commit();
  const source = { number: 11, mergeSha: baseSha, headSha: '4'.repeat(40) };
  const release = { producer: repository, words: 'blue-calm-water', contracts: [{
    name: member.contract, version: member.version, digest: member.digest, npm: { name: member.package },
    sources: [source],
  }] };
  run(['switch', '-qc', branch]);
  mkdirSync(join(workspace, '.contractual'));
  writeFileSync(join(workspace, '.contractual/release.json'), JSON.stringify(release));
  const proposalSha = commit();
  const tree = run(['rev-parse', 'HEAD^{tree}']);
  run(['switch', '-q', 'main']);
  run(['merge', '-q', '--no-ff', '-m', 'approved', branch]);
  const approvalSha = run(['rev-parse', 'HEAD']);
  const context = { target: 'main', repository, push: true, approvalSha, before: baseSha };
  const base = { repo, ref: 'main' };
  const pr = {
    number: 12, title: 'Version Contracts', state: 'closed', merged: true, merged_at: '2026-01-01',
    body: 'Reviewed proposal', user: { ...bot }, base, merge_commit_sha: approvalSha,
    head: { repo, ref: branch, sha: proposalSha },
  };
  const signer = { id: 19864447, login: 'web-flow', type: 'User' };
  const signed = { sha: proposalSha, parents: [{ sha: baseSha }, { sha }], author: { ...bot }, committer: signer,
    commit: { tree: { sha: tree }, verification: { verified: true, reason: 'valid' },
      committer: { name: 'GitHub', email: 'noreply@github.com' }, message: message(baseSha, tree, pr.body) } };
  const tip = { object: { sha: approvalSha } };
  const origin = { number: 11, merged: true, base, merge_commit_sha: baseSha, head: { sha: source.headSha } };
  const responses = new Map<string, unknown>([
    ['', repo], ['commits/' + proposalSha, signed], ['pulls/11', origin], ['pulls/12', pr],
    ['commits/' + approvalSha + '/pulls?per_page=100', [pr]], ['git/ref/heads/main', tip],
  ]);
  async function api(path: string, method = 'GET') {
    assert.equal(method, 'GET');
    assert.ok(responses.has(path), 'Unknown API route ' + path);
    return responses.get(path);
  }
  const plan = { release, request: { protocolVersion: 1, repository, branch: 'main',
    baseSha, proposalSha, approvalSha }, number: pr.number };
  const result = { protocolVersion: 1, repository, approvalSha,
    releaseId: approvalSha.slice(0, 7) + '-' + release.words,
    receipts: [{ ...member, verified: true, status: 'verified', attempted: false, uploaded: false }] };
  return { context, dir, workspace, plan, run, api, commit, pr, signed, tip, origin, result };
}

describe('Merged contract publication', () => {
  it('only accepts pinned default-branch pushes and manual retries', () => {
    assert.equal(trustedEvent(env, event, '').approvalSha, sha);
    assert.equal(trustedEvent({ ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' }, event, event.before).approvalSha,
      event.before);
    assert.throws(() => trustedEvent(env, event, event.before));
    assert.throws(() => trustedEvent(env, { ...event, forced: true }, ''));
    assert.throws(() => trustedEvent({ ...env, GITHUB_EVENT_NAME: 'pull_request_target' }, event, ''));
    assert.throws(() => trustedEvent({ ...env, GITHUB_REF: 'refs/heads/feature' }, event, ''));
    assert.throws(() => trustedEvent({ ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' }, event, 'main'));
  });

  it('binds the live tag to the exact merged approval and its first-parent history', async () => {
    const f = fixture();
    const groupTag = f.result.releaseId;
    const context = { ...f.context, tagged: true, groupTag, before: '0'.repeat(40) };
    const ref = { ref: 'refs/tags/' + groupTag, object: { type: 'commit', sha: f.context.approvalSha } };
    const api = (path: string) => path === 'git/ref/tags/' + groupTag ? ref : f.api(path);
    const tagged = await approval(api, context, f.run);
    assert.deepEqual(tagged.request, { ...f.plan.request, groupTag });
    await assert.rejects(approval(api, { ...context, groupTag: groupTag + 'x' }, f.run), /tag differs/);
    ref.object.type = 'tag';
    await assert.rejects(approval(api, context, f.run), /lightweight tag/);
    ref.object = { type: 'commit', sha };
    await assert.rejects(approval(api, context, f.run), /lightweight tag/);
    ref.object.sha = f.context.approvalSha;
    f.tip.object.sha = f.plan.request.baseSha;
    await assert.rejects(approval(api, context, f.run), /first-parent/);
  });

  it('rechecks a pinned merge on a later trusted push with an unchanged release record', async () => {
    const f = fixture();
    const original = f.context.approvalSha;
    const tip = f.tip.object.sha = f.commit();
    f.run(['switch', '-q', '--detach', original]);
    const context = trustedEvent({ ...env, GITHUB_SHA: tip }, { ...event, after: tip, before: original },
      original, 'true');
    const plan = await approval(f.api, context, f.run);
    assert.deepEqual(plan.request, { ...f.plan.request, readOnly: true });
    await assert.rejects(approval(f.api, { ...context, tipSha: sha }, f.run), /superseded/);
    assert.throws(() => trustedEvent(env, event, '', 'true'), /approval/);
    assert.throws(() => trustedEvent(env, event, original, 'yes'), /approval/);
    assert.throws(() => trustedEvent(env, event, 'main', 'true'), /approval/);
    assert.deepEqual(validateReport(f.result, plan).receipts, f.result.receipts);
    for (const attempt of [{ attempted: true }, { attempted: true, uploaded: true },
      { evidence: { uploadStatus: 201 } }]) {
      assert.throws(() => validateReport({ ...f.result, receipts: [{ ...f.result.receipts[0], ...attempt }] }, plan));
    }
  });

  it('refuses an approval superseded and then restored on the default branch', async () => {
    const f = fixture();
    const path = join(f.workspace, '.contractual/release.json');
    const original = f.context.approvalSha;
    writeFileSync(path, '{"producer":"different"}');
    f.tip.object.sha = f.commit();
    f.run(['switch', '-q', '--detach', original]);
    const check = () => approval(f.api, { ...f.context, readOnly: true, tipSha: f.tip.object.sha }, f.run);
    await assert.rejects(check(), /superseded/);
    f.run(['switch', '-q', 'main']);
    writeFileSync(path, JSON.stringify(f.plan.release));
    f.tip.object.sha = f.commit();
    f.run(['switch', '-q', '--detach', original]);
    await assert.rejects(check(), /superseded/);
  });

  it('matches the actual merged Git tree, bot identity, source PRs and signed description on each retry', async () => {
    const f = fixture();
    assert.deepEqual(await approval(f.api, f.context, f.run), f.plan);
    f.run(['branch', '-D', branch]);
    f.tip.object.sha = f.commit();
    f.run(['switch', '-q', '--detach', f.context.approvalSha]);
    assert.deepEqual(await approval(f.api, { ...f.context, push: false }, f.run), f.plan);
    f.tip.object.sha = f.plan.request.proposalSha;
    await assert.rejects(approval(f.api, f.context, f.run), /first-parent/);
  });

  it('skips unrelated pushes without requesting a package or calling GitHub', async () => {
    const f = fixture();
    f.context.approvalSha = f.commit();
    assert.equal(await approval(() => assert.fail(), f.context, f.run), null);
    await assert.rejects(approval(f.api, { ...f.context, push: false }, f.run), /parents/);
  });

  it('rejects tampering, mismatched PRs, missing provenance and altered parents', async () => {
    for (const change of [
      f => { f.context.before = sha; },
      f => { f.pr.head.sha = sha; },
      f => { f.pr.user.id = 11; },
      f => { f.pr.body += ' edited'; },
      f => { f.pr.merged = false; },
      f => { f.signed.author.id = 0; },
      f => { f.signed.commit.verification.verified = false; },
      f => { f.signed.parents[0].sha = sha; },
      f => { f.origin.head.sha = sha; },
      f => { f.origin.merge_commit_sha = sha; },
    ]) {
      const f = fixture();
      change(f);
      await assert.rejects(approval(f.api, f.context, f.run, async () => {}));
    }
  });

  it('never accepts partial, different or unverified receipts', () => {
    const { plan, result } = fixture();
    const receipt = result.receipts[0];
    for (const patch of [
      { repository: 'other/contracts' }, { approvalSha: sha }, { releaseId: 'another-release' },
      { receipts: [] }, { receipts: [receipt, receipt] }, { receipts: [{ ...receipt, verified: false }] },
      { receipts: [{ ...receipt, digest: 'b'.repeat(64) }] }, { receipts: [{ ...receipt, uploaded: true }] },
    ]) assert.throws(() => validateReport({ ...result, ...patch }, plan));
    const evidence = { metadataStatus: 200, archiveStatus: 200, integrityAvailable: true };
    const value = { ...receipt, evidence: { ...evidence, token: 'redact', uploadStatus: 12345 } };
    assert.deepEqual(validateReport({ ...result, receipts: [value] }, plan).receipts[0].evidence, evidence);
    for (const [attempted, uploaded] of [[true, true], [true, false], [false, false]]) {
      const value = { ...receipt, attempted, uploaded };
      const report = validateReport({ ...result, receipts: [{ ...value, secret: 'redact' }] }, plan);
      assert.deepEqual(report.receipts, [value]);
    }
  });

  it('passes only the CLI protocol, scoped token and isolated Git and npm environment', () => {
    const { dir, workspace, plan, result } = fixture();
    const cli = join(dir, 'cli');
    const file = `#!/usr/bin/env node
const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2), ['action', 'publish']);
assert.deepEqual(JSON.parse(readFileSync(0)), ${JSON.stringify({ ...plan.request, initial: grant })});
assert.equal(process.env.HOME, process.env.TMPDIR);
assert.equal(process.env.GIT_ALLOW_PROTOCOL, '');
assert.equal(process.env.NODE_AUTH_TOKEN, 'token');
assert.equal(process.env.GITHUB_TOKEN, undefined);
console.log(${JSON.stringify(JSON.stringify(result))});`;
    writeFileSync(cli, file, { mode: 0o700 });
    const options = { cli, temp: dir, workspace, core: sha, token: 'token', initial: grant, expected: digest(file) };
    assert.deepEqual(invoke(plan, options), result);
    assert.deepEqual(readdirSync(dir).sort(), ['checkout', 'cli']);
    assert.throws(() => invoke(plan, { ...options, initial: '@org/another@3.0.0' }), /First publication/);
    assert.throws(() => invoke(plan, { ...options, expected: sha }), /pinned CLI/);
    const read = { ...plan, request: { ...plan.request, readOnly: true } };
    assert.throws(() => invoke(read, options), /cannot authorize/);
    const verification = file.replace(JSON.stringify({ ...plan.request, initial: grant }),
      JSON.stringify({ ...read.request, initial: '' }));
    writeFileSync(cli, verification);
    assert.deepEqual(invoke(read, { ...options, expected: digest(verification), initial: '' }), result);
    const failure = '#!/bin/sh\necho "$NODE_AUTH_TOKEN" >&2\nexit 1\n';
    writeFileSync(cli, failure);
    assert.throws(() => invoke(plan, { ...options, expected: digest(failure) }),
      { message: 'Could not verify registry delivery' });
  });
});
