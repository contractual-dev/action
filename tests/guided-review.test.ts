import { describe, expect, it } from 'vitest';
import { project, render, upsert } from '../review/report.mjs';

// Contractual acceptance/features/action-guided-review.feature. The review
// adapter consumes machine data from the pinned CLI, never its raw prose.
const revisions = { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), proposedMergeSha: 'c'.repeat(40) };
const event = { ...revisions, runNumber: '7', workflow: 'd'.repeat(64), repository: 'acme/orders', number: 7, runId: '22', attempt: '1' };
const build = { mergeBase: revisions.baseSha, digest: 'e'.repeat(64), core: 'f'.repeat(40) };
const path = '/paths/~1orders/post/responses/201/content/application~1json/schema/required';
const evidence = { level: 'demonstrated', property: 'items', direction: 'response', mediaType: 'application/json',
  statusCode: '201', example: { id: 'example' } };
const change = { path, category: 'required-removed', severity: 'breaking', oldValue: 'items' };
const contract = 'orders-api';
const fixed = { path: '/paths/~1tracking', category: 'path-added', severity: 'non-breaking' };

function input(proof: unknown = evidence, mode: 'broken' | 'repaired' | 'earlier' = 'broken') {
  const pr = mode === 'broken' ? change : fixed;
  const all = mode === 'repaired' ? [fixed] : mode === 'earlier' ? [fixed, change] : [change];
  function comparison(scope: 'pr' | 'cumulative', changes: typeof fixed[]) {
    const sha = scope === 'pr' ? event.headSha : event.proposedMergeSha;
    return {
      results: [{ contract, summary: { breaking: changes.filter(c => c === change).length }, changes }],
      declaredImpact: { [contract]: { before: { consumers: ['checkout'] }, after: { consumers: ['checkout'] } } },
      findings: changes.map(c => ({ ...c, contract, scope, operation: c === fixed ? 'GET /tracking' : 'POST /orders',
        evidence: c === fixed ? undefined : proof, message: 'PRIVATE RAW MESSAGE',
        after: { file: 'orders.openapi.yaml', sha, line: 24, pointer: c.path } })),
    };
  }
  const { findings: current, ...review } = comparison('pr', [pr]);
  const { findings: cumulative, ...since } = comparison('cumulative', all);
  const repair = mode === 'repaired';
  return { protocolVersion: 1, revisions, repository: event.repository, errors: [] as object[], lintStatus: 'not-run',
    pr: { from: build.mergeBase, to: event.headSha, ...review },
    cumulative: { baselines: { [contract]: { version: '1.0.0', sha: revisions.baseSha } }, to: event.proposedMergeSha, ...since },
    decisions: { [contract]: { prior: '1.0.0', next: repair ? '1.1.0' : '2.0.0', minimum: repair ? 'minor' : 'major',
      requested: repair ? 'minor' : 'major', status: 'covered', freshIntent: true, prBreaking: pr === change, gateFailed: pr === change } },
    findings: current.concat(cumulative),
  };
}
const body = (raw: ReturnType<typeof input>) => render(project(raw, event, build), 'url');
const summary = '| Contract | This PR |';
describe('Guided PR review', () => {
  it('Explain a demonstrated break and show the smallest repair', () => {
    const report = project(input(), event, build);
    const text = render(report, 'url');
    expect(text.match(/\[!CAUTION\]/g)).toHaveLength(1);
    expect(text.split(summary)[0]).toContain('`POST /orders` can now return `201` without `items`');
    expect(text).toContain('Restore `items`');
    expect(text).toContain('/blob/' + event.headSha + '/orders.openapi.yaml#L24');
    expect(text).toContain('{"id":"example"}');
    expect(text).toContain('Rejected by the previous schema');
    expect(text).toContain('Accepted by the proposed schema');
    expect(text).toContain(summary);
    expect(text).toContain('| `orders-api` | Breaking | Major | Covered |');
    expect(text).toContain('<details>');
    expect(text).toContain('Runtime usage and consumer tests are unknown.');
    expect(text).not.toContain('PRIVATE RAW MESSAGE');
    expect(report.findings[0].evidence).toEqual(evidence);
  });

  it.each([
    ['the CLI reports a structural removal only', { ...evidence, level: 'detected', example: undefined }],
    ['the CLI predates structured evidence', null],
    ['the purported example contains untrusted text', { ...evidence, example: { id: 'PRIVATE @team' } }],
    ['the evidence belongs to a different response', { ...evidence, statusCode: '202' }],
    ['the example includes the removed field', { ...evidence, example: { items: [] } }],
    ['the evidence names a different property', { ...evidence, property: 'password' }],
  ])('Withhold unsupported claims when %s', (_, proof) => {
    const report = project(input(proof), event, build);
    const text = render(report, 'url');
    expect(text).toContain('POST /orders');
    expect(text).toContain('required list');
    expect(text).not.toMatch(/can now return|without `items`|Accepted by|PRIVATE|@team|password/);
    expect(JSON.stringify(report)).not.toMatch(/PRIVATE|@team|password/);
    expect(report.failed).toBe(true);
  });

  it('A major changeset cannot repair compatibility', async () => {
    const refs = { base: 'main', head: 'feature' };
    const repo = { full_name: event.repository };
    let comment: {id:number; body:string; user:object} | undefined;
    const writes: string[] = [];
    const api = async (url: string, method = 'GET', data?: { body: string }) => {
      if (method !== 'GET') {
        writes.push(method + ' ' + url);
        comment = { id: 42, body: data!.body, user: { login: 'github-actions[bot]', type: 'Bot' } };
        return comment;
      }
      if (url.startsWith('issues/7/comments?')) return comment ? [comment] : [];
      if (url === 'pulls/7') return { state: 'open', head: { repo, ref: refs.head, sha: event.headSha },
        base: { repo, ref: refs.base, sha: event.baseSha } };
      return { ref: url.slice(4).replace('ref/', 'refs/'), object: { type: 'commit',
        sha: url.endsWith('main') ? event.baseSha : event.headSha } };
    };
    const missing = input();
    Object.assign(missing.decisions[contract], { status: 'missing-intent', next: '', requested: 'none', freshIntent: false });
    const update = (raw: ReturnType<typeof input>, generation: string) => upsert(
      project(raw, { ...event, runId: generation, runNumber: generation }, build), 'url', api, refs);
    await update(missing, '7');
    expect(comment?.body).toContain('| Missing |');
    await update(input(), '8');
    expect(comment?.body).toContain('| Breaking | Major | Covered |');
    expect(comment?.body).toContain('still breaks compatibility');
    await update(input(null, 'repaired'), '9');
    expect(comment?.body).toContain('Review passed');
    expect(comment?.body).not.toMatch(/CAUTION|without `items`|Rejected by/);
    expect(writes).toEqual(['POST issues/7/comments', 'PATCH issues/comments/42', 'PATCH issues/comments/42']);
  });

  it('Distinguish an earlier break from a compatible pull request', () => {
    const raw = input(evidence, 'earlier');
    Object.assign(raw.decisions[contract], { status: 'insufficient', requested: 'minor', next: '1.1.0' });
    const text = body(raw);
    expect(text).toContain('[!WARNING]');
    expect(text).toContain('| Compatible | Major | Insufficient |');
    expect(text).toContain('since approval');
    expect(text).not.toContain('[!CAUTION]');
  });

  it('An unavailable baseline cannot produce a green review', () => {
    const raw = input(null, 'repaired');
    raw.errors.push({scope: 'cumulative', code: 'approval-unavailable'});
    const text = body(raw);
    expect(text).toContain('[!IMPORTANT]');
    expect(text).toContain('Comparison incomplete');
    expect(text).toContain('fetch the complete approval history');
    expect(text).not.toContain('Review passed');
  });
});
