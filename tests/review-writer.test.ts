import { describe, it, expect } from 'vitest';
import { marker, render, upsert } from '../review/report.mjs';

const repo = { full_name: 'team/service' };
const refs = { base: 'master', head: 'feature/review#1' };
const old = {
  repository: repo.full_name, number: 3, headSha: 'b'.repeat(40), baseSha: 'a'.repeat(40),
  runId: '22', attempt: '1', runNumber: '9', workflow: 'f'.repeat(64),
  contracts: [], findings: [], failed: true, hasPrBreaking: true,
};
const fresh = { ...old, runId: '24', runNumber: '10', headSha: 'e'.repeat(40), failed: false, hasPrBreaking: false };
const bot = { login: 'github-actions[bot]', type: 'Bot' };
type Report = typeof old;
type Comment = { id: number; user: typeof bot; body: string };

function github() {
  const state = {
    live: old,
    actual: { base: '', head: '' },
    comments: [{ id: 15, user: bot, body: marker + '\nlegacy' }] as Comment[],
    writes: [] as string[],
    onRead: async () => {},
    onWrite: async () => {},
  };
  const api = async (path: string, method = 'GET', data?: { body: string }) => {
    if (method === 'GET') {
      if (path === 'git/ref/heads/master' || path === 'git/ref/heads/feature/review%231') {
        const side = path.endsWith('/master') ? 'base' : 'head';
        const sha = state.actual[side] || state.live[side === 'base' ? 'baseSha' : 'headSha'];
        return { ref: 'refs/heads/' + refs[side], object: { type: 'commit', sha } };
      }
      if (path === 'pulls/3') {
        const { headSha, baseSha } = state.live;
        const hook = state.onRead;
        state.onRead = async () => {};
        await hook();
        return { state: 'open', head: { repo, ref: refs.head, sha: headSha }, base: { repo, ref: refs.base, sha: baseSha } };
      }
      if (path === 'issues/3/comments?per_page=100&page=1') return structuredClone(state.comments);
      throw new Error('Unexpected read ' + path);
    }
    const id = method === 'POST' ? 16 : 15;
    if (path !== (method === 'POST' ? 'issues/3/comments' : 'issues/comments/15')) throw new Error(path);
    const result = { id, user: bot, body: data!.body };
    state.writes.push(result.body);
    state.comments = [result];
    const hook = state.onWrite;
    state.onWrite = async () => {};
    await hook();
    return result;
  };
  return { state, run: (report: Report) => upsert(report, 'url', api, refs) };
}

describe('serialized review writer', () => {
  it.each(['base', 'head'] as const)('rejects stale PR metadata when the Git %s ref has moved', async side => {
    const { state, run } = github();
    state.actual[side] = 'c'.repeat(40);
    await expect(run(old)).rejects.toThrow(/Stale/);
    expect(state.writes).toHaveLength(0);
  });

  it.each(['base', 'head'] as const)('retires a write when only the Git %s ref changes during PATCH', async side => {
    const { state, run } = github();
    state.onWrite = async () => { state.actual[side] = 'd'.repeat(40); };
    await expect(run(old)).rejects.toThrow(/Stale/);
    expect(state.comments[0].body).toContain('Review superseded');
  });

  it.each([false, true])('rejects an old GET delayed until a newer write (empty=%s)', async empty => {
    const { state, run } = github();
    if (empty) state.comments = [];
    state.onRead = async () => {
      state.live = fresh;
      await run(fresh);
    };
    await expect(run(old)).rejects.toThrow(/Stale/);
    expect(state.writes).toEqual([render(fresh, 'url')]);
    expect(state.comments).toHaveLength(1);
  });

  it('handles an intervening push and a queued writer without publishing stale annotations', async () => {
    const { state, run } = github();
    // The current writer keeps the job lock through post-write validation.
    // Only once it exits can the waiting writer acquire the same PR lock.
    state.onWrite = async () => { state.live = fresh; };
    await expect(run(old)).rejects.toThrow(/Stale/);
    expect(state.comments[0].body).toContain('Review superseded');
    expect(state.comments[0].body).not.toContain('Breaking changes introduced');
    await expect(run(fresh)).resolves.toBe(15);
    expect(state.comments[0].body).toEqual(render(fresh, 'url'));
    await expect(run(old)).rejects.toThrow(/Stale/);
    expect(state.writes).toHaveLength(3);
  });

  it('does not clean up another writer’s result after a delayed PATCH response', async () => {
    const { state, run } = github();
    state.onWrite = async () => {
      state.live = fresh;
      await run(fresh);
    };
    await expect(run(old)).rejects.toThrow(/Stale/);
    expect(state.writes).toEqual([render(old, 'url'), render(fresh, 'url')]);
    expect(state.comments[0].body).toEqual(render(fresh, 'url'));
  });

  it('rejects stale runs and attempts even for identical live heads', async () => {
    const { state, run } = github();
    const next = { ...fresh, headSha: old.headSha };
    const latest = { ...next, attempt: '2' };
    await run(latest);
    await expect(run({ ...old, attempt: '999' })).rejects.toThrow(/Stale/);
    await expect(run(next)).rejects.toThrow(/Stale/);
    await expect(run(latest)).resolves.toBe(15);
    expect(state.writes).toEqual([render(latest, 'url')]);
  });

  it('keeps every pending review and serializes a push during a publish', async () => {
    const { state, run } = github();
    // Model queue: max with no workflow cancellation. Late reruns cannot
    // replace the pending current review or interrupt the active writer.
    let tail = Promise.resolve();
    const enqueue = (report: Report) => {
      const result = tail.then(() => run(report));
      tail = result.then(() => {}, () => {});
      return result;
    };
    let started!: () => void;
    let release!: () => void;
    const writing = new Promise<void>(resolve => { started = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    state.onWrite = async () => { started(); await waiting; };
    const active = enqueue(old);
    await writing;
    state.live = fresh;
    const current = enqueue(fresh);
    const stale = enqueue({ ...old, attempt: '2' });
    release();
    const outcomes = await Promise.allSettled([active, current, stale]);
    expect(outcomes.map(o => o.status)).toEqual(['rejected', 'fulfilled', 'rejected']);
    expect(state.comments).toHaveLength(1);
    expect(state.comments[0].body).toEqual(render(fresh, 'url'));
    expect(state.writes).toHaveLength(3);
  });

  it('fails closed on inconsistent writer identity', async () => {
    const { state, run } = github();
    await run(old);
    await expect(run({ ...old, workflow: 'a'.repeat(64) })).rejects.toThrow(/writer/);
    await expect(run({ ...old, runId: '77' })).rejects.toThrow(/Stale/);
    expect(state.writes).toHaveLength(1);
  });

  it('refuses duplicate markers and never edits human comments', async () => {
    const { state, run } = github();
    state.comments.push({ ...state.comments[0], id: 17 });
    await expect(run(old)).rejects.toThrow(/Duplicate/);
    expect(state.writes).toHaveLength(0);
    state.comments = [{ ...state.comments[0], user: { login: 'test', type: 'User' } }];
    await expect(run(old)).resolves.toBe(16);
    expect(state.writes).toHaveLength(1);
  });
});

it('leaves an unrelated PR quiet and still clears stale feedback after a revert', async () => {
  const { state, run } = github();
  const unrelated = { ...old, hasChanges: false, hasPrBreaking: false, failed: false };
  const previous = state.comments;
  state.comments = [];
  await expect(run(unrelated)).resolves.toBeNull();
  expect(state.writes).toHaveLength(0);
  state.comments = previous;
  await expect(run(unrelated)).resolves.toBe(15);
  expect(state.comments[0].body).toContain('Review passed');
});
