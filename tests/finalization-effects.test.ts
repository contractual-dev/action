import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'vitest';
import { digest } from '../proposal/proposal.mjs';
import { marker } from '../review/report.mjs';
import { emitEvidence, confirmSelection } from '../publish/evidence.mjs';
import { trustedEvent } from '../publish/publish.mjs';
import { features, readReport, recheck } from '../finalize/handoff.mjs';
import { applyEffects } from '../finalize/effects.mjs';
import { github } from '../finalize/github.mjs';

const repository = 'org/contracts';
const approvalSha = 'c'.repeat(40);
const words = 'quiet-blue-sky';
const releaseId = 'ccccccc-' + words;
const run = { mode: 'publish', repository, runId: 43, attempt: 1, approvalSha, releaseId, sourceSha: approvalSha };
const request = { repository, approvalSha, groupTag: releaseId, readOnly: true, branch: 'main' };
const members = ['payments', 'orders'].map((name, i) => ({
  name, version: '1.0.' + i, digest: digest(name), npm: { name: '@org/' + name },
  sources: [{ number: i + 5, mergeSha: 'a'.repeat(40) }],
}));
const plan = { number: 18, request, release: { words, producer: repository, contracts: members } };
const enabled = { comments: true, attachments: true, release: true };
const bytes = (name: string) => Buffer.from('exact registry bytes ' + name);
const bot = { id: 41898282, login: 'github-actions[bot]', type: 'Bot' };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function evidence(partial = true) {
  const temp = mkdtempSync(join(tmpdir(), 'finalize-'));
  dirs.push(temp);
  const workspace = join(temp, 'checkout');
  mkdirSync(workspace);
  const path = join(temp, 'registry.json');
  const receipts = members.map((m, i) => {
    const verified = !(i && partial);
    return { contract: m.name, package: m.npm.name, version: m.version, digest: m.digest,
      attempted: true, verified, uploaded: verified, status: verified ? 'verified' : 'unresolved',
      ...(verified && { archiveSha256: digest(bytes(m.name)) }) };
  });
  const outputs: Record<string, string> = {};
  emitEvidence({ run, path }, plan.number, { releaseId, receipts },
    (k: string, v: string) => { outputs[k] = v; }, () => {}, 'registry-secret');
  const opts = { temp, workspace, path, expected: outputs['report-sha256'] };
  const report = readReport(opts, run, plan);
  const raw = { protocolVersion: 1, approvalSha, repository, releaseId,
    receipts: receipts.map(r => ({ ...r, attempted: false, uploaded: false })) };
  const cli = join(temp, 'trusted-fixture');
  // Exercise execFileSync, the reduced credential environment, validated
  // success and partial paths, and cleanup without contacting a registry.
  const source = [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const req = JSON.parse(fs.readFileSync(0));",
    "if (!req.readOnly || !req.githubRelease || !req.captureArchives || req.initial ||",
    "    process.env.NODE_AUTH_TOKEN !== 'registry-secret' || process.env.GITHUB_TOKEN) process.exit(2);",
    'const output = ' + JSON.stringify(raw) + ';',
    "for (const r of output.receipts) if (r.verified) fs.writeFileSync(process.env.TMPDIR + '/' + r.archiveSha256 + '.tgz', 'exact registry bytes ' + r.contract);",
    "process.stdout.write(JSON.stringify(output));",
    "if (output.receipts.some(r => !r.verified)) { console.error('publication-incomplete'); process.exitCode = 1; }",
  ].join('\n');
  writeFileSync(cli, source, { mode: 0o700 });
  const cliOptions = { ...opts, cli, token: 'registry-secret', expected: digest(source), core: approvalSha };
  const archives = recheck(plan, report, enabled, cliOptions);
  assert.equal(archives.length, partial ? 1 : 2);
  return { opts, report, archives, cliOptions, raw };
}

function simulated() {
  const writes: string[] = [];
  const assets: { id: number; name: string; digest: string; size: number; state: string }[] = [];
  const comment = { id: 55, user: bot, body: marker + '\nOriginal check' };
  const state = { sha: approvalSha, release: null as any, denied: false, lost: '', editAt: 0, reads: 0 };
  const transport = async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error');
    assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer api-secret');
    const parsed = new URL(url);
    assert.equal(parsed.hostname, Buffer.isBuffer(init.body) ? 'uploads.github.com' : 'api.github.com');
    const path = parsed.pathname.replace('/repos/' + repository + '/', '');
    if (init.method !== 'GET') writes.push(init.method + ' ' + path);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    if (path === 'git/ref/tags/' + releaseId) return Response.json({
      ref: 'refs/tags/' + releaseId, object: { sha: state.sha, type: 'commit' },
    });
    if (path === 'releases/tags/' + releaseId) {
      if (++state.reads === state.editAt) state.release.body += '\nConcurrent edit';
      return state.release ? Response.json(state.release) : Response.json({}, { status: 404 });
    }
    if (path === 'releases') {
      assert.equal(body.make_latest, 'false');
      assert.equal(body.tag_name, releaseId);
      assert.equal(body.target_commitish, approvalSha);
      assert.doesNotMatch(body.body, /\.tgz/);
      state.release = { ...body, id: 37, immutable: false, author: bot,
        html_url: 'https://github.com/' + repository + '/releases/tag/' + releaseId };
      if (state.lost === 'create') throw Error('lost response');
      return Response.json(state.release);
    }
    if (path === 'releases/37/assets') {
      if (init.method === 'GET') return Response.json(assets);
      const name = parsed.searchParams.get('name')!;
      assert.deepEqual(body, bytes(name.split('-')[1]));
      assets.push({ id: 80 + assets.length, name, digest: 'sha256:' + digest(body), size: body.length, state: 'uploaded' });
      if (state.lost === 'upload') throw Error('lost response');
      return Response.json(assets.at(-1));
    }
    if (path === 'releases/37') {
      assert.deepEqual(Object.keys(body), ['body']);
      state.release.body = body.body;
      return Response.json(state.release);
    }
    if (path === 'issues/5/comments') return Response.json([comment]);
    if (path === 'issues/6/comments') return Response.json([]);
    if (path === 'issues/comments/55') {
      if (state.denied) return Response.json({ detail: 'api-secret' }, { status: 403 });
      comment.body = body.body;
      return Response.json(comment);
    }
    assert.fail('Unexpected API operation ' + path);
  };
  const api = github(repository, 'api-secret', transport);
  return { writes, assets, state, comment, apply: ({ report, archives }: ReturnType<typeof evidence>) =>
    applyEffects(api, plan, run, report, archives, enabled) };
}

describe('GitHub Release opt-in and evidence binding', () => {
  it('defaults to no effects, requires an explicit audience and never enables attachments alone', () => {
    const read = (opts: Record<string, string>) => features((k: string) => opts[k]);
    assert.deepEqual(read({}), { release: false, comments: false, attachments: false });
    assert.throws(() => read({ attachments: 'true' }));
    assert.throws(() => read({ comments: 'true' }));
    assert.throws(() => read({ release: 'true', 'same-audience': 'true' }));
    assert.throws(() => read({ comments: '1', 'same-audience': 'true' }));
    assert.deepEqual(read({ release: 'true', attachments: 'true', comments: 'true',
      'same-audience': 'true', 'group-tag': releaseId }), enabled);
  });
  it('requires explicit matching tag creation, never a force update or unrelated tag', async () => {
    const ref = 'refs/tags/' + releaseId;
    const env = { GITHUB_REPOSITORY: repository, GITHUB_SHA: approvalSha, GITHUB_REF: ref,
      GITHUB_EVENT_NAME: 'push', GITHUB_SERVER_URL: 'https://github.com' };
    const event = { repository: { full_name: repository, default_branch: 'main' }, ref, after: approvalSha, created: true };
    const context = trustedEvent(env, event, '', 'false', releaseId);
    await confirmSelection(context, plan, '', '');
    assert.throws(() => trustedEvent(env, event, '', 'false'));
    assert.throws(() => trustedEvent(env, event, '', 'false', releaseId + 'x'));
    assert.throws(() => trustedEvent(env, { ...event, created: false }, '', 'false', releaseId));
    await assert.rejects(confirmSelection(context, plan, releaseId + 'x', ''));
  });
  it('rejects stale, substituted, inconsistent or conflicting evidence before any write', async () => {
    const input = evidence();
    const { opts, report, archives, cliOptions, raw } = input;
    assert.throws(() => readReport(opts, { ...run, attempt: 2 }, plan));
    assert.throws(() => readReport(opts, { ...run, approvalSha: 'a'.repeat(40) }, plan));
    assert.throws(() => readReport({ ...opts, expected: 'f'.repeat(64) }, run, plan));
    const json = JSON.parse(readFileSync(opts.path, 'utf8'));
    json.deliveries[1].verified = true;
    writeFileSync(opts.path, JSON.stringify(json));
    assert.throws(() => readReport({ ...opts, expected: digest(readFileSync(opts.path)) }, run, plan));
    raw.receipts[0].archiveSha256 = 'a'.repeat(64);
    assert.throws(() => recheck(plan, report, { ...enabled, attachments: false }, cliOptions, () => raw));
    const { writes, apply } = simulated();
    archives[0].bytes = Buffer.from('substitution');
    await assert.rejects(apply(input));
    assert.deepEqual(writes, []);
  });
  it('announces partial delivery, preserves edits, and never reuploads confirmed assets', async () => {
    const { state, assets, comment, writes, apply } = simulated();
    const partial = evidence();
    await apply(partial);
    assert.equal(assets.length, 1);
    assert.match(state.release.body, /orders@1.0.1.*unresolved.*unavailable/);
    assert.match(state.release.body, /payments@1.0.0.*verified.*\.tgz/);
    assert.match(comment.body, /Original check[\s\S]*payments@1.0.0.*Version PR.*Release/);
    assert.doesNotMatch(comment.body, /orders/);
    const count = writes.length;
    await apply(partial);
    assert.equal(writes.length, count);
    Object.assign(state.release, { title: 'Human title', make_latest: 'true', body: 'Human notes\n' + state.release.body });
    await apply(evidence(false));
    assert.equal(assets.length, 2);
    assert.equal(state.release.title, 'Human title');
    assert.equal(state.release.make_latest, 'true');
    assert.match(state.release.body, /^Human notes[\s\S]+orders@1.0.1.*verified.*\.tgz/);
    assert.equal(writes.filter(path => path === 'POST releases').length, 1);
    assert.equal(writes.filter(path => path === 'PATCH issues/comments/55').length, 1);
  });
  it.each(['create', 'upload'])('rechecks after a lost %s response without duplicate writes', async lost => {
    const { state, apply, writes } = simulated();
    const input = evidence();
    state.lost = lost;
    await assert.rejects(apply(input));
    assert.doesNotMatch(state.release.body, /\.tgz/);
    state.lost = '';
    await apply(input);
    assert.equal(writes.filter(path => path === 'POST releases').length, 1);
    assert.equal(writes.filter(path => path === 'POST releases/37/assets').length, 1);
  });
  it('rejects moved tags, conflicting digests, unrelated releases and concurrent edits', async () => {
    const { state, assets, apply, writes } = simulated();
    const input = evidence();
    state.sha = 'b'.repeat(40);
    await assert.rejects(apply(input));
    assert.deepEqual(writes, []);
    state.sha = approvalSha;
    await apply(input);
    const count = writes.length;
    const original = assets[0].digest;
    assets[0].digest = 'sha256:' + 'f'.repeat(64);
    await assert.rejects(apply(input));
    assets[0].digest = original;
    state.editAt = state.reads + 2;
    await assert.rejects(apply(evidence(false)));
    state.release.body = 'Unrelated';
    await assert.rejects(apply(input));
    assert.equal(writes.length, count);
  });
  it('records denied feedback separately, redacts network details and skips immutable releases', async () => {
    const { state, apply, writes } = simulated();
    state.denied = true;
    const result = await apply(evidence());
    assert.equal(result.verifiedUploads.length, 1);
    assert.equal(result.feedback[0].number, 5);
    assert.doesNotMatch(JSON.stringify(result), /api-secret|registry-secret/);
    state.release.immutable = true;
    const count = writes.length;
    const replay = await apply(evidence(false));
    assert.equal(replay.release.immutable, true);
    assert.deepEqual(writes.slice(count), ['PATCH issues/comments/55']);
  });
});
