import { describe, it, expect, vi } from 'vitest';
import { groups, marker, project, render, upsert } from '../review/report.mjs';

const revisions = { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), proposedMergeSha: 'c'.repeat(40) };
const event = { ...revisions, runNumber: '8', workflow: 'e'.repeat(64), repository: 'org/service', number: 7, runId: '42', attempt: '1' };
const build = { core: 'd'.repeat(40), digest: 'e'.repeat(64), mergeBase: revisions.baseSha };
const approved = 'f'.repeat(40);
const file = '.contractual/contracts/api/openapi.yaml';

function fixture() {
  const findings = ['/payments', '/latest'].map(route => ({
    scope: 'pr', operation: 'GET ' + route, path: '/paths/' + route + '/get/responses/200',
    contract: 'api', severity: 'breaking', category: 'type-widened', message: 'PRIVATE RAW MESSAGE',
    after: { file, sha: event.headSha, pointer: '/components/schemas/Payment/properties/id/type', line: 29 },
  }));
  const previous = {
    scope: 'cumulative', operation: 'GET /legacy', path: '/paths/~1legacy',
    contract: 'api', severity: 'breaking', category: 'path-removed',
    before: { file, sha: approved, pointer: '/paths/~1legacy', line: 5 },
  };
  return {
    protocolVersion: 1, revisions, repository: event.repository, errors: [], lintStatus: 'not-run',
    pr: { from: build.mergeBase, to: event.headSha, results: [{ contract: 'api', summary: { breaking: 2 }, changes: [{}, {}] }] },
    cumulative: {
      baselines: { api: { version: '2.4.0', sha: approved } }, to: event.proposedMergeSha,
      results: [{ contract: 'api', summary: { breaking: 1 }, changes: [{}] }],
    },
    decisions: { api: { prior: '2.4.0', next: '3.0.0', minimum: 'major', requested: 'major', status: 'covered',
      freshIntent: true, prBreaking: true, gateFailed: true } },
    findings: [...findings, previous],
  };
}

describe('review feedback', () => {
  it('keeps strict policy separate from version intent and groups shared locations', () => {
    const report = project(fixture(), event, build);
    expect(report.failed).toBe(true);
    expect(JSON.stringify(report)).not.toContain('PRIVATE RAW MESSAGE');
    expect(groups(report)).toEqual([{ file, line: 29, message: expect.stringContaining('GET /payments, GET /latest') }]);
    expect(render(report, 'url')).toContain('/blob/' + approved + '/' + file + '#L5');
  });

  it('passes a compatible PR when the approved API still has a cumulative break', () => {
    const raw = fixture();
    raw.findings = raw.findings.filter(f => f.scope !== 'pr');
    raw.pr.results = [];
    Object.assign(raw.decisions.api, { prBreaking: false, gateFailed: false });
    const report = project(raw, event, build);
    expect(report).toMatchObject({ failed: false, hasBreaking: true, hasPrBreaking: false });
    expect(groups(report)).toEqual([]);
    Object.assign(raw.decisions.api, { status: 'missing-pr-intent', freshIntent: false });
    expect(project(raw, event, build).failed).toBe(true);
  });

  it('rejects stale, missing and inconsistent evidence', () => {
    const raw = fixture();
    expect(() => project({ ...raw, errors: [{}] }, event, build)).toThrow();
    expect(() => project({ ...raw, cumulative: undefined }, event, build)).toThrow();
    expect(() => project({ ...raw, findings: [] }, event, build)).toThrow();
    expect(() => project(raw, { ...event, headSha: approved }, build)).toThrow();
    raw.decisions.api.gateFailed = false;
    expect(() => project(raw, event, build)).toThrow();
  });

  it('updates only the marked bot comment, and never writes to a stale head or base', async () => {
    const report = project(fixture(), event, build);
    const repo = { full_name: event.repository };
    const refs = { head: 'feature', base: 'main' };
    const live = { state: 'open', head: { repo, ref: refs.head, sha: event.headSha }, base: { repo, ref: refs.base, sha: event.baseSha } };
    const api = vi.fn(async (path: string) => {
      if (path.startsWith('issues/7/comments?')) return [
        { id: 1, user: { login: 'user', type: 'User' }, body: marker + '\n' },
        { id: 2, user: { login: 'github-actions[bot]', type: 'Bot' }, body: marker + '\nold' },
      ];
      if (path === 'pulls/7') return live;
      if (path.startsWith('git/ref/heads/')) {
        const branch = path.endsWith('/main') ? live.base : live.head;
        return { ref: 'refs/heads/' + branch.ref, object: { type: 'commit', sha: branch.sha } };
      }
      return { id: 2 };
    });
    expect(await upsert(report, 'url', api, refs)).toBe(2);
    expect(api).toHaveBeenCalledWith('issues/comments/2', 'PATCH', expect.anything());
    expect(api).toHaveBeenCalledWith('git/ref/heads/main');
    expect(api).toHaveBeenCalledWith('git/ref/heads/feature');
    for (const field of ['headSha', 'baseSha']) {
      api.mockClear();
      await expect(upsert({ ...report, [field]: approved }, 'url', api, refs)).rejects.toThrow(/Stale/);
      expect(api).toHaveBeenCalledTimes(2);
    }
  });
});

function withImpact() {
  const raw = fixture();
  const pr = {
    before: { consumers: ['old-client'] },
    after: { providers: ['billing'], consumers: ['checkout', 'storefront'] },
  };
  const cumulative = {
    before: {},
    after: { consumers: ['checkout', 'logistics', 'storefront'] },
  };
  return {
    ...raw,
    pr: { ...raw.pr, declaredImpact: { api: pr } },
    cumulative: { ...raw.cumulative, declaredImpact: { api: cumulative } },
  };
}

describe('workspace declarations', () => {
  it('retains previous consumers and separates both comparisons without changing the gate', () => {
    const raw = withImpact();
    const report = project(raw, event, build);
    expect(report.contracts[0].declaredImpact).toMatchObject({
      pr: raw.pr.declaredImpact.api,
      cumulative: raw.cumulative.declaredImpact.api,
    });
    const body = render(report, 'url');
    expect(body).toContain('Merge base → PR head · `old-client` → `checkout`, `storefront`');
    expect(body).toContain('Last approval → proposed merge · none declared → `checkout`, `logistics`, `storefront`');
    expect(body).toContain('Runtime usage and consumer tests are unknown.');
    const old = project(fixture(), event, build);
    expect(render(old, 'url')).not.toContain('Declared workspace consumers');
    expect(report.failed).toBe(old.failed);
    expect(groups(report)).toEqual(groups(old));
  });

  it('reports no matching declarations without claiming there are no callers', () => {
    const raw = withImpact();
    raw.findings = raw.findings.filter(f => f.scope !== 'pr');
    Object.assign(raw, { pr: { from: build.mergeBase, to: event.headSha, results: [] } });
    Object.assign(raw.decisions.api, { prBreaking: false, gateFailed: false });
    raw.cumulative.declaredImpact.api.after = { consumers: [] };
    const report = project(raw, event, build);
    expect(report).toMatchObject({ failed: false, hasBreaking: true });
    expect(render(report, 'url')).toContain('Last approval → proposed merge · none declared → none declared');
    expect(render(report, 'url')).not.toContain('Merge base → PR head');
  });

  it('rejects mismatched, duplicate, missing and malformed declaration evidence', () => {
    for (const declaredImpact of [{}, { other: { before: {}, after: {} } }, { api: { before: {} } },
      { api: { before: {}, after: { consumers: ['same', 'same'] } } },
      { api: { before: {}, after: { consumers: null } } }, { api: { before: {}, after: [] } }, undefined]) {
      const raw = withImpact();
      expect(() => project({ ...raw, pr: { ...raw.pr, declaredImpact } }, event, build)).toThrow();
    }
  });

  it('limits comment size and excludes unsafe service names from both projection and comment', () => {
    const raw = withImpact();
    const names = Array.from({ length: 12 }, (_, i) => 'service-' + (i + 10));
    raw.pr.declaredImpact.api.after = {
      providers: ['<img src="bad">'],
      consumers: [...names, 'malicious\n@mention', 'evil`name', 'a'.repeat(2048)],
    };
    const report = project(raw, event, build);
    const body = render(report, 'url');
    expect(JSON.stringify(report)).not.toMatch(/malicious|mention|evil|<img|a{2048}/);
    expect(report.contracts[0].declaredImpact.pr.after).toMatchObject({
      consumers: names, providers: [], omittedProviders: 1, omittedConsumers: 3,
    });
    expect(body).toContain('7 more');
    expect(body).toContain('3 names withheld');
    expect(body).not.toMatch(/service-21|malicious|mention|evil|<img/);
  });
});

describe('native review outputs', () => {
  it('retains both verdicts in advisory mode and still fails uncovered changes', () => {
    const raw = fixture();
    raw.decisions.api.gateFailed = false;
    const report = project(raw, event, build, false);
    expect(report).toMatchObject({ hasChanges: true, failed: false, hasPrBreaking: true, hasBreaking: true,
      sourceSha: event.headSha, mode: 'pr-check', changesetCreated: false });
    expect(groups(report)).toEqual([]);
    raw.decisions.api.status = 'insufficient';
    expect(project(raw, event, build, false).failed).toBe(true);
  });

  it('retains the completed PR verdict while withholding an unknown cumulative verdict', () => {
    const raw = fixture();
    raw.pr.results[0].changes = [{ severity: 'breaking' }, { severity: 'breaking' }];
    const failure = { scope: 'cumulative', code: 'approval-unavailable', message: 'private workspace data' };
    const report = project({ ...raw, errors: [failure], cumulative: undefined }, event, build);
    expect(report).toMatchObject({ failed: true, hasPrBreaking: true, hasChanges: true });
    expect(report).not.toHaveProperty('hasBreaking');
    expect(render(report, 'url')).toContain('fetch the complete approval history');
    expect(JSON.stringify(report)).not.toContain(failure.message);
  });

  it('explains missing history without returning false verdicts or data from another repository', () => {
    const raw = { ...fixture(), pr: undefined, cumulative: undefined, repository: undefined,
      errors: [{ scope: 'pr', code: 'history-unavailable' }] };
    const report = project(raw, event, build);
    expect(report.failed).toBe(true);
    expect(report).not.toHaveProperty('hasBreaking');
    expect(report).not.toHaveProperty('hasPrBreaking');
    expect(render(report, 'url')).toContain('Fetch complete history');
    expect(() => project({ ...raw, repository: 'another/repo' }, event, build)).toThrow();
  });
});

describe('first registration', () => {
  const initial = () => ({
    ...fixture(), findings: [],
    pr: { from: build.mergeBase, to: event.headSha, results: [] },
    cumulative: { to: event.proposedMergeSha, results: [], baselines: {} },
    decisions: { orders: { status: 'initial', prior: '', next: '1.0.0', minimum: 'none',
      requested: 'initial', prBreaking: false, gateFailed: false, freshIntent: true } },
  });

  it('reports a first version without asserting a compatibility baseline', () => {
    const report = project(initial(), event, build);
    expect(report).toMatchObject({ failed: false, hasChanges: true, hasPrBreaking: false, findings: [] });
    const body = render(report, 'url');
    expect(body).toContain('New contract');
    expect(body).toContain('Initial version `1.0.0`');
    expect(body).not.toContain('Last approval');
    const waiting = initial();
    waiting.decisions.orders.freshIntent = false;
    expect(project(waiting, event, build).hasChanges).toBe(false);
  });

  it('cannot treat a missing approval as a successful existing review', () => {
    const raw = initial();
    raw.decisions.orders.status = 'covered';
    expect(() => project(raw, event, build)).toThrow();
    expect(() => project({ ...initial(), cumulative: { ...initial().cumulative, baselines: {
      orders: { sha: approved, version: '1.0.0' },
    } } }, event, build)).toThrow();
    const invalid = initial();
    invalid.decisions.orders.prBreaking = true;
    expect(() => project(invalid, event, build)).toThrow();
  });

  it('links to the actual service document and rejects unsafe annotation paths', () => {
    const raw = fixture();
    const location = raw.findings[0].after!;
    location.file = 'services/payments/components/Money.yaml';
    expect(render(project(raw, event, build), 'url')).toContain('/services/payments/components/Money.yaml#L29');
    for (const bad of ['../other.json', 'service/../secret.json', '.github/a.yaml', '/root/x.json',
      'service/x.yaml\nfoo', 'a/node_modules/y.json', '.contractual/contracts/other/openapi.yaml']) {
      location.file = bad;
      expect(() => project(raw, event, build)).toThrow();
    }
  });
});
