import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { apply, branch, expectedTree, git, landed, render, scheduledCommits, validate } from '../proposal/proposal.mjs';

const first = 'a'.repeat(40);
const second = 'b'.repeat(40);
const treeOne = 'c'.repeat(40);
const treeTwo = 'd'.repeat(40);
const head = 'e'.repeat(40);
const origin = { number: 1, mergeSha: first, headSha: head };
const repository = 'org/service';
const target = 'master';
const actionsBot = { login: 'github-actions[bot]', id: 41898282, type: 'Bot' };
const githubSigner = { login: 'web-flow', id: 19864447, type: 'User' };
const context = { phase: 'propose', target, repository, baseSha: first,
  associations: [origin], isAncestor: () => true, needsPR: () => false };

function proposal(baseSha = first) {
  const contracts = [{ name: 'payments', prior: '2.4.0', next: '3.0.0' }];
  if (baseSha === second) contracts.push({ name: 'orders', prior: '1.8.2', next: '1.8.3' });
  const payload = { producer: repository, contracts: contracts.map(c => ({
    name: c.name, version: c.next, sources: c.name === 'payments' ? [origin] : [],
  })) };
  return {
    protocolVersion: 1, repository, baseSha, contracts, files: [
      { path: '.contractual/release.json', content: JSON.stringify(payload) },
      ...contracts.flatMap(c => [
        { path: '.contractual/contracts/' + c.name + '/version.json', content: JSON.stringify({ version: c.next }) },
        { path: '.contractual/contracts/' + c.name + '/CHANGELOG.md', content: '# ' + c.next },
        { path: '.contractual/changesets/' + c.name + '.md', content: null },
      ]),
    ],
  };
}

function mergedHistory() {
  return Array.from({ length: 100 }, (_, i) =>
    ({ state: 'closed', merged_at: 'then', number: i + 100, head: { sha: first } }));
}

function fixture(history: unknown[] = []) {
  const state = { base: first, tip: null, commits: {}, pr: null, requests: [], deny: false, move: false };
  const repo = { full_name: repository };
  const live = () => ({ ...state.pr, base: { repo, ref: target, sha: state.cached ? first : state.base },
    head: { repo, ref: branch, sha: state.tip } });
  async function api(path, method = 'GET', data) {
    if (method !== 'GET') state.requests.push([method, path]);
    if (path === 'git/ref/heads/master') return { object: { sha: state.base } };
    if (path === 'git/ref/heads/' + branch) return state.tip ? { object: { sha: state.tip } } : null;
    if (path.startsWith('commits/')) return state.commits[path.slice('commits/'.length)];
    if (path.startsWith('pulls?')) {
      const params = new URLSearchParams(path.slice('pulls?'.length));
      assert.equal(params.get('head'), 'org:' + branch);
      assert.equal(params.get('state'), 'all');
      assert.equal(params.get('sort'), 'created');
      assert.equal(params.get('direction'), 'asc');
      assert.equal(params.get('per_page'), '100');
      const offset = (Number(params.get('page') ?? 1) - 1) * 100;
      const rows = state.pr ? [...history, live()] : history;
      return rows.slice(offset, offset + 100);
    }
    if (path.startsWith('git/commits/')) return { tree: { sha: 'f'.repeat(40) } };
    if (path === 'git/trees') return { sha: state.base === first ? treeOne : treeTwo };
    if (path === 'git/commits') {
      const sha = state.base === first ? '1'.repeat(40) : '2'.repeat(40);
      const commit = { message: data.message, verification: { verified: true, reason: 'valid' },
        tree: { sha: data.tree }, committer: { name: 'GitHub', email: 'noreply@github.com' } };
      state.commits[sha] = { sha, author: state.author ?? actionsBot, committer: state.committer ?? actionsBot,
        commit, parents: data.parents.map(sha => ({ sha })) };
      if (state.move) state.base = second;
      return { sha, ...commit };
    }
    if (path === 'git/refs' && method === 'POST') {
      assert.equal(data.ref, 'refs/heads/' + branch);
      state.tip = data.sha;
      return {};
    }
    if (path === 'git/refs/heads/' + branch && method === 'PATCH') {
      assert.equal(data.force, false);
      assert.deepEqual(state.commits[data.sha].parents.map(p => p.sha), [second, state.tip]);
      state.tip = data.sha;
      return {};
    }
    if (path === 'pulls' && method === 'POST') {
      if (state.deny) throw Error('denied');
      assert.equal(state.pr, null);
      state.pr = { ...data, user: { login: 'github-actions[bot]', type: 'Bot' }, number: 9, state: 'open' };
      return live();
    }
    if (path === 'pulls/9') {
      if (method === 'PATCH') Object.assign(state.pr, data);
      return live();
    }
    throw Error('Unexpected endpoint ' + path);
  }
  async function run(overrides = {}) {
    const ctx = { ...context, baseSha: state.base, ...overrides };
    const plan = proposal(ctx.baseSha);
    return apply(api, ctx, plan, validate(plan, ctx), ctx.baseSha === first ? treeOne : treeTwo);
  }
  return { run, state };
}

describe('Version Contracts proposal-only path', () => {
  it('opens after 100 merged proposals and reuses the one open PR on the next page', async () => {
    const { run, state } = fixture(mergedHistory());
    assert.equal((await run()).number, 9);
    state.requests = [];
    assert.deepEqual(await run(), { number: 9, tip: state.tip, changed: false });
    assert.deepEqual(state.requests, []);
  });

  it('respects an unapproved closure on a later page', async () => {
    const { run, state } = fixture(mergedHistory());
    await run();
    state.requests = [];
    state.pr = { ...state.pr, state: 'closed' };
    await assert.rejects(run(), /closed without approval/);
    assert.deepEqual(state.requests, []);
  });

  it('rejects repeated pages without writes', async () => {
    const { run, state } = fixture([...mergedHistory(), ...mergedHistory()]);
    await assert.rejects(run(), /Ambiguous proposal history/);
    assert.deepEqual(state.requests, []);
  });

  it('rejects two open proposals on different pages without writes', async () => {
    const history = mergedHistory();
    const { run, state } = fixture(history);
    await run();
    state.requests = [];
    history[0].state = 'open';
    await assert.rejects(run(), /Ambiguous proposal history/);
    assert.deepEqual(state.requests, []);
  });

  it('creates one PR, updates it without force, and repeats without writes', async () => {
    const { run, state } = fixture();
    assert.equal((await run()).number, 9);
    assert.match(state.pr.body, /3\.0\.0/);
    assert.match(state.pr.body, /\/pull\/1/);
    assert.doesNotMatch(state.pr.body, /orders/);
    state.base = second;
    assert.equal((await run()).number, 9);
    assert.match(state.pr.body, /3\.0\.0/);
    assert.match(state.pr.body, /1\.8\.3/);
    state.requests = [];
    assert.equal((await run()).changed, false);
    assert.deepEqual(state.requests, []);
  });

  it('recognizes GitHub signing an Actions-authored commit before writing any ref', async () => {
    const { state, run } = fixture();
    state.committer = githubSigner;
    assert.equal((await run()).number, 9);
    assert.equal((await run()).changed, false);
    const verify = { phase: 'verify', number: 9, headSha: state.tip };
    assert.equal((await run(verify)).changed, false);
    const signed = state.commits[state.tip].commit;
    signed.verification.verified = false;
    await assert.rejects(run(verify), /unverified/);
    signed.verification.verified = true;
    state.base = second;
    assert.equal((await run()).number, 9);
  });

  it('rejects human-authored, spoofed or unsigned web-flow commits before any ref write', async () => {
    for (const override of [
      { author: { login: 'human', id: 1, type: 'User' } },
      { author: { ...actionsBot, id: 1 } },
      { committer: { ...githubSigner, id: 1 } },
      { committer: { ...githubSigner, login: 'other' } },
    ]) {
      const { state, run } = fixture();
      Object.assign(state, { committer: githubSigner }, override);
      await assert.rejects(run(), /unverified/);
      assert.equal(state.tip, null);
      assert.equal(state.pr, null);
    }
  });

  it('recovers after a denied PR creation without a second branch commit', async () => {
    const { run, state } = fixture();
    state.deny = true;
    await assert.rejects(run(), /denied/);
    assert.ok(state.tip);
    state.deny = false;
    state.requests = [];
    assert.equal((await run()).number, 9);
    assert.deepEqual(state.requests, [['POST', 'pulls']]);
  });

  it('uses the reviewed tree for read-only verification and rejects a different head', async () => {
    const { run, state } = fixture();
    await run({ phase: 'plan' });
    assert.deepEqual(state.requests, []);
    await run();
    state.requests = [];
    const verify = { phase: 'verify', headSha: state.tip, number: 9 };
    assert.equal((await run(verify)).changed, false);
    await assert.rejects(run({ ...verify, headSha: head }), /differs/);
    const previous = state.pr.body;
    state.pr.body = 'manual notes';
    await assert.rejects(run(verify), /description differs/);
    state.pr.body = previous;
    state.pr.user = { login: 'human', type: 'User' };
    await assert.rejects(run(verify), /differs/);
    state.pr.user = { login: 'github-actions[bot]', type: 'Bot' };
    state.base = second;
    await assert.rejects(run(verify), /differs/);
    assert.deepEqual(state.requests, []);
  });

  it('keeps the ref untouched if the source moves before the write', async () => {
    const { run, state } = fixture();
    state.move = true;
    await assert.rejects(run(), /branch moved/);
    assert.equal(state.tip, null);
    assert.equal(state.pr, null);
  });

  it('preserves a manually edited PR or commit', async () => {
    const { run, state } = fixture();
    await run();
    state.requests = [];
    state.pr.user = { login: 'human', type: 'User' };
    await assert.rejects(run(), /Unexpected open proposal/);
    state.pr.user = { login: 'github-actions[bot]', type: 'Bot' };
    state.pr.body = 'manual notes';
    await assert.rejects(run(), /manually edited/);
    state.commits[state.tip].commit.verification.verified = false;
    await assert.rejects(run(), /unverified edits/);
    assert.deepEqual(state.requests, []);
  });

  it('handles stale PR cache fields using live refs', async () => {
    const { state, run } = fixture();
    await run();
    state.base = second;
    state.cached = true;
    assert.equal((await run()).number, 9);
  });

  it('accepts only independently confirmed landed PRs', async () => {
    const list = [{ number: 1, merged_at: 'then', merge_commit_sha: first }];
    const pr = { number: 1, merged: true, base: { ref: target, repo: { full_name: repository } },
      merge_commit_sha: first, head: { sha: head } };
    const api = async path => path === 'pulls/1' ? pr : list;
    assert.deepEqual(await landed(api, context, [first]), [origin]);
    assert.deepEqual(await landed(api, context, [second]), []);
    pr.merged = false;
    await assert.rejects(landed(api, context, [first]), /Invalid source/);
  });

  it('waits for a landed merge association and fails closed if it stays unavailable', async () => {
    const merged = { ...context, needsPR: () => true };
    let searches = 0;
    const api = async path => {
      if (path === 'pulls/1') return {
        number: 1, merged: true, base: { ref: target, repo: { full_name: repository } },
        merge_commit_sha: first, head: { sha: head },
      };
      return ++searches === 3 ? [{ number: 1, merged_at: 'then', merge_commit_sha: first }] : [];
    };
    const pause = async () => {};
    assert.deepEqual(await landed(api, merged, [first], pause), [origin]);
    assert.equal(searches, 3);
    await assert.rejects(landed(api, merged, [first], pause), /Retry after GitHub indexes/);
    assert.equal(searches, 8);
    assert.deepEqual(await landed(api, context, [first], pause), []);
    assert.equal(searches, 9);
  });

  it('rejects substitutions, forged associations and paths outside the plan', () => {
    const plan = proposal();
    assert.ok(render(plan).includes('payments'));
    assert.throws(() => validate(plan, { ...context, associations: [] }), /Unverified/);
    assert.throws(() => validate(plan, { ...context, baseSha: second }), /Unexpected/);
    for (const path of ['../x', '.github/workflows/x.yml', '.contractual/contracts/other/version.json']) {
      assert.throws(() => validate({ ...plan, files: [...plan.files, { path, content: 'poison' }] }, context));
    }
    assert.throws(() => validate({ ...plan, files: [...plan.files, plan.files[0]] }, context));
  });

  it('recomputes the full tree independently of worktree edits without changing the index', () => {
    const dir = mkdtempSync(join(tmpdir(), 'proposal-fixture-'));
    const run = (args, options = {}) => git(args, { ...options, cwd: dir });
    try {
      run(['init', '-q']);
      const file = '.contractual/changesets/payments.md';
      mkdirSync(join(dir, '.contractual/changesets'), { recursive: true });
      writeFileSync(join(dir, file), 'major');
      writeFileSync(join(dir, 'README.md'), 'manual');
      run(['add', '.']);
      run(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'seed']);
      const base = run(['rev-parse', 'HEAD']);
      assert.deepEqual(scheduledCommits(base, run), [base]);
      const plan = proposal(base);
      const files = validate(plan, { ...context, baseSha: base });
      const original = run(['write-tree']);
      writeFileSync(join(dir, 'README.md'), 'preserve');
      const expected = expectedTree(base, files, run);
      assert.equal(run(['write-tree']), original);
      assert.equal(run(['diff', '--name-only']), 'README.md');
      for (const f of files) {
        if (f.sha === null) run(['rm', '-q', f.path]);
        else {
          const filename = join(dir, f.path);
          mkdirSync(join(filename, '..'), { recursive: true });
          writeFileSync(filename, f.content);
          run(['add', f.path]);
        }
      }
      assert.equal(run(['write-tree']), expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('initial approval', () => {
  it('validates a first proposal without rewriting the registered version or service source', () => {
    const plan = proposal();
    plan.contracts[0].prior = '';
    const initial = '.contractual/changesets/initial-payments.md';
    plan.files = [
      { path: '.contractual/release.json', content: JSON.stringify({ producer: repository, contracts: [
        { name: 'payments', prior: '', version: '3.0.0', sources: [origin],
          changesets: [{ path: initial, bump: 'initial', summary: 'Register payments at 3.0.0.' }] },
      ] }) },
      { path: '.contractual/contracts/payments/CHANGELOG.md', content: '## 3.0.0' },
      { path: initial, content: null },
    ];
    assert.equal(validate(plan, context).length, 3);
    assert.match(render(plan), /New contract \| 3.0.0/);
    for (const path of ['services/payments/openapi.yaml', '.contractual/contracts/payments/version.json']) {
      assert.throws(() => validate({ ...plan, files: [...plan.files, { path, content: '{}' }] }, context));
    }
    plan.files[2].path = '.contractual/changesets/unrelated.md';
    assert.throws(() => validate(plan, context));
  });
});
