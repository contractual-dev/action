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
const releaseName = 'Contracts · 2026-04-22 (#18)';
const download = 'https://github.com/' + repository + '/releases/download/' + releaseId + '/';
const run = { mode: 'publish', repository, runId: 43, attempt: 1, approvalSha, releaseId, sourceSha: approvalSha };
const request = { repository, approvalSha, groupTag: releaseId, readOnly: true, branch: 'main' };
// Approval order deliberately differs from the display order.
const members = [
  { name: 'payments', type: 'openapi', prior: '0.9.0', version: '1.0.0', bump: 'major',
    summary: 'Require a payment reference', number: 5, mergeSha: 'a'.repeat(40) },
  { name: 'orders', type: 'json-schema', prior: '1.0.0', version: '1.0.1', bump: 'patch',
    summary: 'Clarify order status values', number: 6, mergeSha: 'b'.repeat(40) },
].map(({ name, type, prior, version, bump, summary, number, mergeSha }) => ({
  name, type, prior, version, digest: digest(name), npm: { name: '@org/' + name },
  changesets: [{ mergeSha, bump, summary, path: '.contractual/changesets/' + name + '.md' }],
  sources: [{ number, mergeSha }],
}));
const plan = { number: 18, approvalDate: '2026-04-22', request, release: { words, producer: repository, contracts: members } };
const enabled = { comments: true, attachments: true, release: true };
const bytes = (name: string) => Buffer.from('exact registry bytes ' + name);
const bot = { id: 41898282, login: 'github-actions[bot]', type: 'Bot' };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function links(notes: string) {
  return Array.from(notes.matchAll(/\]\(<?(https:\/\/[^)>]+)>?\)/g), match => match[1]);
}

function evidence(partial = true, attempt = 1) {
  const context = { ...run, attempt };
  const temp = mkdtempSync(join(tmpdir(), 'finalize-'));
  dirs.push(temp);
  const workspace = join(temp, 'checkout');
  mkdirSync(workspace);
  const path = join(temp, 'registry.json');
  const receipts = members.map((m, i) => {
    const verified = !(i && partial);
    return { contract: m.name, package: m.npm.name, version: m.version, digest: m.digest,
      attempted: attempt === 1, verified, uploaded: attempt === 1 && verified, status: verified ? 'verified' : 'unresolved',
      ...(verified && { archiveSha256: digest(bytes(m.name)) }) };
  });
  const outputs: Record<string, string> = {};
  emitEvidence({ run: context, path }, plan.number, { releaseId, receipts },
    (k: string, v: string) => { outputs[k] = v; }, () => {}, 'registry-secret');
  const opts = { temp, workspace, path, expected: outputs['report-sha256'] };
  const report = readReport(opts, context, plan);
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
  return { context, opts, report, archives, cliOptions, raw };
}

function simulated() {
  const writes: string[] = [];
  const assets: { id: number; name: string; digest: string; size: number; state: string }[] = [];
  const comment = { id: 55, user: bot, body: marker + '\nOriginal check' };
  const state = { sha: approvalSha, release: null as any, denied: false, lost: '', editAt: 0, renameAt: 0, reads: 0 };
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
      if (state.reads === state.renameAt) state.release.name = 'Concurrent rename';
      return state.release ? Response.json(state.release) : Response.json({}, { status: 404 });
    }
    if (path === 'releases') {
      assert.equal(body.make_latest, 'false');
      assert.equal(body.tag_name, releaseId);
      assert.equal(body.target_commitish, approvalSha);
      assert.ok(!body.generate_release_notes);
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
      assert.equal(init.method, 'PATCH');
      assert.ok(Object.keys(body).every(key => key === 'body' || key === 'name'));
      if ('name' in body) {
        assert.ok(!state.release.name);
        assert.equal(body.name, releaseName);
      }
      Object.assign(state.release, body);
      if (state.lost === 'update') throw Error('lost response');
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
  return { writes, assets, state, comment, apply: ({ context, report, archives }: ReturnType<typeof evidence>, selected = enabled) =>
    applyEffects(api, plan, context, report, archives, selected) };
}

describe('GitHub Release opt-in and evidence binding', () => {
  it('keeps the verified release link when Notify replays a combined delivery', async () => {
    const { writes, apply, comment } = simulated();
    const delivery = evidence(false);
    await apply(delivery);
    const original = comment.body;
    assert.ok(original.includes('/releases/tag/' + releaseId));
    writes.length = 0;
    const notify = { release: false, comments: true, attachments: false };
    await apply({ ...delivery, archives: [] }, notify);
    assert.deepEqual(writes, []);
    assert.equal(comment.body, original);

    comment.body = original.replace('github.com/' + repository + '/releases/', 'example.invalid/releases/');
    await apply({ ...delivery, archives: [] }, notify);
    assert.deepEqual(writes, ['PATCH issues/comments/55']);
    assert.doesNotMatch(comment.body, /example\.invalid|\[Release\]/);
    assert.ok(comment.body.includes('@org/payments@1.0.0'));
  });

  it('confines each writer to its own effect across a retry, even with conflicting inputs', async () => {
    const inputs: Record<string, string> = {
      release: 'true', comments: 'true', attachments: 'true', 'group-tag': releaseId, 'same-audience': 'true',
    };
    const release = features((key: string) => inputs[key], 'release');
    const notify = features((key: string) => inputs[key], 'notify');
    assert.deepEqual(release, { release: true, comments: false, attachments: true });
    assert.deepEqual(notify, { release: false, comments: true, attachments: false });
    const { writes, apply, comment, assets } = simulated();
    const delivery = evidence();
    await apply(delivery, release);
    assert.equal(assets.length, 1);
    assert.equal(comment.body, marker + '\nOriginal check');
    assert.ok(writes.every(path => !path.includes('issues/')));
    writes.length = 0;
    const readOnly = { ...delivery, archives: [] };
    await apply(readOnly, notify);
    assert.match(comment.body, /payments@1.0.0/);
    assert.doesNotMatch(comment.body, /orders@|Download|releases\/download/);
    assert.deepEqual(writes, ['PATCH issues/comments/55']);
    writes.length = 0;
    await apply(delivery, release);
    await apply(readOnly, notify);
    assert.deepEqual(writes, []);
  });

  it('requires audience consent on both paths and an existing tag only for release', () => {
    const consent = (key: string) => key === 'same-audience' ? 'true' : '';
    for (const action of ['release', 'notify']) {
      assert.throws(() => features(() => '', action));
    }
    assert.throws(() => features(consent, 'release'));
    assert.deepEqual(features(consent, 'notify'), { release: false, attachments: false, comments: true });
  });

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
    assert.equal(state.release.name, releaseName);
    const notes = state.release.body;
    assert.deepEqual(notes.match(/^## .+$/gm), ['## Orders', '## Payments']);
    assert.ok(notes.includes('**1.0.0 → 1.0.1** · Patch · JSON Schema'));
    assert.ok(notes.includes('**0.9.0 → 1.0.0** · Major · OpenAPI'));
    assert.deepEqual(notes.match(/^- .+$/gm), [
      '- Clarify order status values [#6](https://github.com/org/contracts/pull/6)',
      '- Require a payment reference [#5](https://github.com/org/contracts/pull/5)',
    ]);
    assert.ok(notes.includes('[Version Contracts #18](https://github.com/org/contracts/pull/18)'));
    assert.match(notes, /Registry unresolved.*Download unavailable/);
    assert.doesNotMatch(notes, /npm install @org\/orders|org-orders-1\.0\.1\.tgz/);
    assert.match(notes, /npm install @org\/payments@1\.0\.0/);
    assert.ok(links(notes).includes(download + 'org-payments-1.0.0.tgz'));
    assert.match(comment.body, /Original check[\s\S]*payments@1.0.0.*Version PR.*Release/);
    assert.doesNotMatch(comment.body, /orders/);
    const count = writes.length;
    await apply(partial);
    assert.equal(writes.length, count);
    Object.assign(state.release, { name: 'Human title', make_latest: 'true', body: 'Human notes\n' + notes });
    await apply(evidence(false));
    assert.equal(assets.length, 2);
    assert.equal(state.release.name, 'Human title');
    assert.equal(state.release.make_latest, 'true');
    assert.match(state.release.body, /^Human notes[\s\S]+npm install @org\/orders@1\.0\.1/);
    assert.deepEqual(links(state.release.body).filter(url => url.startsWith(download)),
      [download + 'org-orders-1.0.1.tgz', download + 'org-payments-1.0.0.tgz']);
    assert.equal(state.release.body.match(/Registry verified/g)?.length, 2);
    assert.doesNotMatch(state.release.body, /unresolved|unavailable/);
    assert.equal(writes.filter(path => path === 'POST releases').length, 1);
    assert.equal(writes.filter(path => path === 'PATCH issues/comments/55').length, 1);
  });
  it('upgrades an untitled legacy release in place and recovers a lost PATCH without repeating it', async () => {
    const { state, assets, apply, writes } = simulated();
    await apply(evidence(false));
    const originalAssets = structuredClone(assets);
    const expected = 'Operator notes\n\n' + state.release.body + '\n\nRunbook';
    Object.assign(state.release, { name: null, make_latest: 'true', body: [
      'Operator notes', '', '<!-- contractual:downloads -->',
      '- `@org/payments@1.0.0` · Registry verified · Download `org-payments-1.0.0.tgz`',
      '- `@org/orders@1.0.1` · Registry verified · Download `org-orders-1.0.1.tgz`',
      '<!-- /contractual:downloads -->', '', 'Runbook',
    ].join('\n') });
    writes.length = 0;
    state.lost = 'update';
    await assert.rejects(apply(evidence(false, 2)), /lost response/);
    assert.deepEqual(writes, ['PATCH releases/37']);
    state.lost = '';
    const replay = await apply(evidence(false, 3));
    assert.deepEqual(replay.verifiedUploads, []);
    assert.equal(replay.release.available, 2);
    assert.equal(state.release.id, 37);
    assert.equal(state.release.name, releaseName);
    assert.equal(state.release.body, expected);
    assert.equal(state.release.tag_name, releaseId);
    assert.equal(state.release.make_latest, 'true');
    assert.deepEqual(assets, originalAssets);
    assert.deepEqual(writes, ['PATCH releases/37']);
  });
  it('does not overwrite a title added between the initial read and a pending title repair', async () => {
    const { state, apply, writes } = simulated();
    const input = evidence(false);
    await apply(input);
    state.release.name = '';
    state.renameAt = state.reads + 2;
    writes.length = 0;
    await assert.rejects(apply(input), /Release changed/);
    assert.equal(state.release.name, 'Concurrent rename');
    assert.deepEqual(writes, []);
  });
  it.each(['create', 'upload'])('rechecks after a lost %s response without duplicate writes', async lost => {
    const { state, apply, writes } = simulated();
    const input = evidence();
    state.lost = lost;
    await assert.rejects(apply(input), /lost response/);
    assert.equal(state.release.name, releaseName);
    assert.match(state.release.body, /Require a payment reference/);
    assert.doesNotMatch(state.release.body, /\.tgz/);
    state.lost = '';
    await apply(evidence(true, 2));
    assert.ok(state.release.body.includes(download + 'org-payments-1.0.0.tgz'));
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
    Object.assign(state.release, { immutable: true, name: null });
    const original = structuredClone(state.release);
    const count = writes.length;
    const replay = await apply(evidence(false));
    assert.equal(replay.release.immutable, true);
    assert.deepEqual(state.release, original);
    assert.deepEqual(writes.slice(count), ['PATCH issues/comments/55']);
  });
});
