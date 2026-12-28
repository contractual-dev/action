import assert from 'node:assert/strict';

export const marker = '<!-- contractual:revision-review:v1 -->';
const commit = /^[0-9a-f]{40}$/;
const field = value => typeof value === 'string' && value.length <= 2048 && !/[\x00-\x1f\x7f]/.test(value);
const code = value => '`' + value.replaceAll('`', "'") + '`';
const covered = d => ['covered', 'unchanged', 'initial'].includes(d.status);

function sourceFile(file, contract) {
  if (typeof file !== 'string' || file.length > 2048 || !/\.(?:ya?ml|json)$/i.test(file)) return false;
  const parts = file.split('/');
  if (parts[0] === '.contractual') {
    if (parts[1] !== 'contracts' || parts[2] !== contract) return false;
    parts.splice(0, 3);
  }
  return parts.length > 0 && parts.every(p => /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(p) && p !== 'node_modules');
}
const reason = f => {
  if (f.category === 'type-widened' && f.path.includes('/responses/')) {
    const id = f.after?.pointer.match(/^\/components\/schemas\/([a-zA-Z0-9_-]+)\/properties\/([a-zA-Z0-9_-]+)\/type$/);
    const field = id ? id[1] + '.' + id[2] : 'The response field';
    const transition = /^Type widened from ("[a-z]+"|\["[a-z]+"(?:,"[a-z]+")*\]) to (\["[a-z]+"(?:,"[a-z]+")*\]) at /.exec(f.message || '');
    if (transition) {
      const types = raw => [JSON.parse(raw)].flat().join(' or ');
      return field + ' now allows ' + types(transition[2]) + '. Preserve ' + types(transition[1]) + ' for existing clients.';
    }
    return field + ' allows additional types. Restore the previous response type for existing clients.';
  }
  if (f.category === 'path-removed') return 'Route removed. Check callers of the previous API.';
  if (f.category === 'path-added') return 'Route added.';
  return f.category.replaceAll('-', ' ');
};

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Service names are arbitrary configuration strings. Keep only simple labels
// in the report and comment. Count the rest so redaction cannot hide a risk.
function declarations(row) {
  assert(object(row));
  const out = {};
  for (const role of ['providers', 'consumers']) {
    const names = Object.hasOwn(row, role) ? row[role] : [];
    assert(Array.isArray(names) && names.every(name => typeof name === 'string' && name.trim()));
    assert.equal(new Set(names).size, names.length);
    const visible = names.filter(name => /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._/-]{0,79}$/u.test(name));
    out[role] = visible;
    if (visible.length < names.length) {
      out[role === 'consumers' ? 'omittedConsumers' : 'omittedProviders'] = names.length - visible.length;
    }
  }
  return out;
}

function consumerList({ consumers, omittedConsumers = 0 }) {
  const parts = consumers.slice(0, 5).map(code);
  if (consumers.length > 5) parts.push((consumers.length - 5) + ' more');
  if (omittedConsumers) parts.push(omittedConsumers + (omittedConsumers === 1 ? ' name withheld' : ' names withheld'));
  return parts.join(', ') || 'none declared';
}

// Both phases validate against the event. Never render raw documents, diff
// values, command diagnostics, arbitrary Markdown or changeset bodies.
export function project(raw, event, build, strict = true) {
  const { repository, baseSha, headSha, proposedMergeSha } = event;
  assert.equal(raw.protocolVersion, 1);
  // A shallow or malformed merge fails before the workspace is loaded.
  if (!raw.repository && !raw.pr && !raw.cumulative && raw.errors?.length) {
    assert(raw.errors.every(e => e.scope === 'pr' && ['history-unavailable', 'revision-mismatch'].includes(e.code)));
  } else {
    assert.equal(raw.repository, repository);
  }
  assert.deepEqual(raw.revisions, { baseSha, headSha, proposedMergeSha });
  assert.equal(typeof strict, 'boolean');
  assert(Array.isArray(raw.errors));
  assert.equal(raw.lintStatus, 'not-run');
  for (const sha of [baseSha, headSha, proposedMergeSha, build.core]) assert.match(sha, commit);
  assert.match(build.digest, /^[0-9a-f]{64}$/);
  const common = { reportVersion: 1, version: '1', mode: 'pr-check', sourceSha: headSha,
    ...event, strict, changesetCreated: false, build, lintStatus: raw.lintStatus };
  if (raw.errors.length) {
    // Diagnostics are codes from the trusted checker. Never forward arbitrary
    // text from project files, unresolved references or parser exceptions.
    const remedies = new Map([
      ['history-unavailable', 'Fetch complete history and the proposed merge, then retry.'],
      ['revision-mismatch', 'Refresh the PR and verify the checkout matches the proposed merge.'],
      ['workspace-unavailable', 'Check contract directories, service declarations and versions on both revisions.'],
      ['unknown-contract', 'Resolve changeset references to missing contracts.'],
      ['document-unavailable', 'Check both documents and resolve their schema references.'],
      ['approval-unavailable', 'Check producer identity and fetch the complete approval history.'],
    ]);
    const errors = raw.errors.map(({ scope, code }) => {
      assert(['pr', 'cumulative', 'intent'].includes(scope) && remedies.has(code));
      return { scope, code, remedy: remedies.get(code) };
    });
    const result = { ...common, failed: true, errors, contracts: [], findings: [] };
    if (raw.pr && errors.every(e => e.scope === 'cumulative')) {
      assert.match(raw.pr.from, commit);
      assert.equal(raw.pr.from, build.mergeBase);
      assert.equal(raw.pr.to, headSha);
      assert(Array.isArray(raw.pr.results));
      for (const row of raw.pr.results) {
        assert(Array.isArray(row.changes));
        assert.equal(row.summary.breaking, row.changes.filter(c => c.severity === 'breaking').length);
        assert(row.changes.every(c => ['breaking', 'non-breaking', 'patch'].includes(c.severity)));
      }
      result.hasPrBreaking = raw.pr.results.some(row => row.summary.breaking > 0);
      result.hasChanges = raw.pr.results.some(row => row.changes.length > 0);
    }
    return result;
  }
  assert.match(raw.pr?.from, commit);
  assert.equal(raw.pr.to, headSha);
  assert.equal(raw.pr.from, build.mergeBase, 'Different merge base');
  assert.equal(raw.cumulative?.to, proposedMergeSha);
  const names = Object.keys(raw.decisions).sort();
  assert(names.length > 0 && object(raw.cumulative.baselines));
  const existing = names.filter(name => raw.decisions[name].status !== 'initial');
  assert.deepEqual(Object.keys(raw.cumulative.baselines).sort(), existing);
  const contracts = names.map(name => {
    assert.match(name, /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
    const { prior, next, minimum, requested, status, freshIntent, prBreaking, gateFailed } = raw.decisions[name];
    if (status === 'initial') {
      assert(prior === '' && minimum === 'none' && requested === 'initial' && typeof freshIntent === 'boolean');
      assert.match(next, /^\d+\.\d+\.\d+(?:[-+][0-9a-zA-Z.+-]+)?$/);
      assert(prBreaking === false && gateFailed === false);
      return { name, prior, next, minimum, requested, status, freshIntent, prBreaking, gateFailed };
    }
    const { sha, version } = raw.cumulative.baselines[name];
    assert.match(sha, commit);
    assert.equal(prior, version);
    assert([prior, next, minimum, requested, status].every(field));
    assert([prBreaking, gateFailed, freshIntent].every(v => typeof v === 'boolean'));
    assert.equal(gateFailed, strict && prBreaking, 'Breaking policy mismatch');
    assert(['covered', 'unchanged', 'missing-pr-intent', 'missing-intent', 'insufficient'].includes(status));
    return { name, approval: sha, prior, next, minimum, requested, status, freshIntent, prBreaking, gateFailed };
  });
  const findings = raw.findings.map(f => {
    assert(['pr', 'cumulative'].includes(f.scope) && existing.includes(f.contract));
    assert(['breaking', 'non-breaking', 'patch'].includes(f.severity));
    const { scope, contract, severity, category, path, operation = '' } = f;
    assert([category, path, operation].every(field));
    assert.match(category, /^[a-z0-9-]+$/);
    const mapped = { scope, contract, severity, category, path, operation };
    for (const key of ['before', 'after']) {
      if (!f[key]) continue;
      const { sha, file, line, pointer } = f[key];
      const old = scope === 'pr' ? raw.pr.from : raw.cumulative.baselines[contract].sha;
      const current = scope === 'pr' ? headSha : proposedMergeSha;
      assert.equal(sha, key === 'before' ? old : current);
      assert(sourceFile(file, contract), 'Invalid contract source path');
      assert(Number.isSafeInteger(line) && line > 0 && field(pointer));
      mapped[key] = { sha, file, line, pointer };
    }
    return { ...mapped, explanation: reason(f) };
  });
  // Earlier v1 CLIs omit this extension. If either comparison has it,
  // require observations for every changed contract in both comparisons.
  const hasDeclarations = Object.hasOwn(raw.pr, 'declaredImpact') || Object.hasOwn(raw.cumulative, 'declaredImpact');
  for (const scope of ['pr', 'cumulative']) {
    const results = raw[scope].results;
    assert(Array.isArray(results));
    assert.equal(new Set(results.map(r => r.contract)).size, results.length);
    assert(results.every(r => existing.includes(r.contract)));
    const { declaredImpact } = raw[scope];
    if (hasDeclarations && (results.length || declaredImpact !== undefined)) {
      assert(object(declaredImpact));
      assert.deepEqual(Object.keys(declaredImpact).sort(), results.map(r => r.contract).sort());
    }
    for (const c of contracts) {
      const list = findings.filter(f => f.scope === scope && f.contract === c.name);
      const result = results.find(r => r.contract === c.name);
      const breaks = list.filter(f => f.severity === 'breaking').length;
      assert.equal(result ? result.summary.breaking : 0, breaks);
      assert.equal(result ? result.changes.length : 0, list.length);
      if (hasDeclarations && result) {
        const row = declaredImpact[c.name];
        assert(object(row));
        c.declaredImpact ??= {};
        c.declaredImpact[scope] = { before: declarations(row.before), after: declarations(row.after) };
      }
      if (scope === 'pr') assert.equal(c.prBreaking, breaks > 0);
      else c.cumulativeBreaking = breaks > 0;
    }
  }
  return { ...common, mergeBase: raw.pr.from, errors: [], hasChanges: findings.some(f => f.scope === 'pr') ||
      contracts.some(c => c.status === 'initial' && c.freshIntent),
    hasPrBreaking: contracts.some(c => c.prBreaking),
    hasBreaking: contracts.some(c => c.cumulativeBreaking),
    failed: contracts.some(c => c.gateFailed || !covered(c)), contracts, findings };
}

export function groups(report) {
  if (report.strict === false) return [];
  const byLine = new Map();
  for (const f of report.findings) {
    if (f.scope !== 'pr' || f.severity !== 'breaking' || !f.after) continue;
    const key = f.after.file + ':' + f.after.line;
    if (!byLine.has(key)) byLine.set(key, { ...f.after, operations: new Set(), messages: new Set() });
    const group = byLine.get(key);
    group.operations.add(f.operation || f.path);
    group.messages.add(f.explanation);
  }
  return [...byLine.values()].map(g => ({ file: g.file, line: g.line,
    message: [...g.messages].join(' ') + ' Affects ' + [...g.operations].join(', ') }));
}

export function render(report, artifact) {
  const repo = 'https://github.com/' + report.repository;
  const link = loc => loc ? ' [source](' + repo + '/blob/' + loc.sha + '/' + loc.file + '#L' + loc.line + ')' : '';
  const lines = [marker, writerStamp(report), '## Contractual · ' + (report.errors?.length ? 'Comparison incomplete' : report.hasPrBreaking ? 'Breaking changes introduced' :
    report.failed ? 'Changeset required' : 'Review passed'), '',
    'Reviewed [' + report.headSha.slice(0, 8) + '](' + repo + '/commit/' + report.headSha + ') · [JSON report](' +
    artifact + ') · [Run](' + repo + '/actions/runs/' + report.runId + '/attempts/' + report.attempt + ')', ''];
  for (const error of report.errors ?? []) {
    lines.push('- ' + code(error.scope) + ' · ' + code(error.code) + ' · ' + error.remedy, '');
  }
  if (report.strict === false && report.hasPrBreaking) {
    lines.push('PR breaking changes are advisory. Version coverage is still required.', '');
  }
  const pr = report.findings.filter(f => f.scope === 'pr');
  const key = f => JSON.stringify([f.contract, f.category, f.path, f.severity]);
  const current = new Set(pr.map(key));
  const earlier = report.findings.filter(f => f.scope === 'cumulative' && !current.has(key(f)));
  for (const c of report.contracts) {
    if (c.status === 'initial') {
      if (c.freshIntent) lines.push('### ' + code(c.name) + ' · New contract', '',
        'Initial version ' + code(c.next) + ' awaits approval in Version Contracts. No previous version to compare.', '');
      continue;
    }
    if (c.status === 'unchanged' && !c.prBreaking) continue;
    lines.push('### ' + code(c.name), '',
      'Last approval [' + code(c.prior) + '](' + repo + '/commit/' + c.approval + ')' +
      (c.next ? ' → ' + code(c.next) + ' proposed' : '') + ' · Minimum bump ' + code(c.minimum) +
      ' · Changeset ' + code(c.status), '');
    if (c.gateFailed && covered(c)) lines.push('The changeset covers the version bump. The PR still breaks compatibility.', '');
    if (!covered(c)) lines.push(c.status === 'insufficient' ? 'Increase the requested bump to cover the cumulative changes.' :
      'Add or amend a changeset for this contract in this PR.', '');
    if (c.declaredImpact) {
      lines.push('**Declared workspace consumers**', '');
      for (const [scope, label] of [['pr', 'Merge base → PR head'], ['cumulative', 'Last approval → proposed merge']]) {
        const impact = c.declaredImpact[scope];
        if (impact) lines.push('- ' + label + ' · ' + consumerList(impact.before) + ' → ' + consumerList(impact.after));
      }
      lines.push('', 'Only direct local declarations are shown. Runtime usage and consumer tests are unknown.', '');
    }
    for (const [heading, items] of [['This pull request', pr], ['Other changes since approval', earlier]]) {
      const rows = items.filter(f => f.contract === c.name);
      if (!rows.length) continue;
      lines.push('**' + heading + '**', '');
      const itemsBySource = new Map();
      for (const f of rows) {
        const loc = f.after || f.before;
        const id = JSON.stringify([loc, f.category, f.severity, f.explanation, loc ? '' : f.path]);
        if (!itemsBySource.has(id)) itemsBySource.set(id, { ...f, uses: new Set() });
        itemsBySource.get(id).uses.add(f.operation || f.path);
      }
      for (const f of [...itemsBySource.values()].slice(0, 20)) {
        const loc = f.after || f.before;
        lines.push('- ' + [...f.uses].map(code).join(', ') + ' · ' + f.severity +
          ' · ' + f.explanation + (loc?.pointer ? ' ' + code(loc.pointer) : '') + link(loc));
      }
      if (itemsBySource.size > 20) lines.push('- See the JSON report for the full list.');
      lines.push('');
    }
  }
  lines.push('Compatibility and version coverage only. Lint did not run.');
  const body = lines.join('\n');
  assert(body.length < 64000, 'Review exceeds the GitHub comment limit');
  return body;
}

// Scope the sequence to one workflow. Run IDs are opaque; only the workflow
// run number and the attempt within that same run have an ordering.
const positive = /^[1-9]\d{0,19}$/;
function writerStamp({ workflow, runNumber, runId, attempt }) {
  assert.match(workflow, /^[a-f0-9]{64}$/);
  for (const n of [runNumber, runId, attempt]) assert.match(n, positive);
  return '<!-- contractual:writer:v1 ' + [workflow, runNumber, runId, attempt].join(' ') + ' -->';
}

function checkOrder(previous, report) {
  const stamp = previous?.body.split('\n', 2)[1];
  if (!stamp?.startsWith('<!-- contractual:writer:')) return; // pre-serialization v1 comment
  const match = /^<!-- contractual:writer:v1 ([a-f0-9]{64}) ([1-9]\d{0,19}) ([1-9]\d{0,19}) ([1-9]\d{0,19}) -->$/.exec(stamp);
  assert(match && match[1] === report.workflow, 'Unexpected review writer');
  const [, , run, id, attempt] = match;
  assert(BigInt(run) < BigInt(report.runNumber) ||
    (run === report.runNumber && id === report.runId && BigInt(attempt) <= BigInt(report.attempt)),
  'Stale review generation');
}

async function ownedComment(number, api) {
  const comments = [];
  for (let page = 1; ; page++) {
    const batch = await api('issues/' + number + '/comments?per_page=100&page=' + page);
    comments.push(...batch.filter(c => c.user?.login === 'github-actions[bot]' &&
      c.user.type === 'Bot' && c.body?.startsWith(marker + '\n')));
    if (batch.length < 100) break;
  }
  assert(comments.length <= 1, 'Duplicate review comments require inspection');
  if (!comments.length) return undefined;
  const { id, body } = comments[0];
  assert(Number.isSafeInteger(id) && id > 0);
  return { id, body };
}

// All writers must share the non-cancelling job lock described in README.md.
// GitHub's issue-comment API has no atomic PR-head precondition. Checking the
// live PR alone cannot stop an older PATCH from landing after a newer PATCH.
export async function upsert(report, artifact, api, refs) {
  const { number, headSha, baseSha, repository } = report;
  const body = render(report, artifact);
  const current = async () => {
    const live = await api('pulls/' + number);
    if (live.state !== 'open' || live.head.repo?.full_name !== repository ||
      live.base.repo?.full_name !== repository || live.head.sha !== headSha || live.base.sha !== baseSha ||
      live.base.ref !== refs.base || live.head.ref !== refs.head) return false;
    // PR metadata can lag the branch tips. Compare the authoritative Git refs
    // even when both SHAs in the live PR still match the event.
    const matches = async (name, expected) => {
      const parts = name.split('/');
      assert(parts.every(p => p && p !== '.' && p !== '..'), 'Invalid branch ref');
      const ref = await api('git/ref/heads/' + parts.map(encodeURIComponent).join('/'));
      return ref?.ref === 'refs/heads/' + name && ref.object?.type === 'commit' && ref.object.sha === expected;
    };
    const [base, head] = await Promise.all([matches(refs.base, baseSha), matches(refs.head, headSha)]);
    return base && head;
  };
  const before = await ownedComment(number, api);
  assert(await current(), 'Stale or untrusted PR. No feedback written.');
  checkOrder(before, report);
  // If the PR read was delayed, neither overwrite an intervening update nor
  // POST a duplicate first comment. Abort instead of retrying the old report.
  const latest = await ownedComment(number, api);
  assert.deepEqual(latest, before, 'Stale comment snapshot');
  if (!latest && report.hasChanges === false && !report.failed) return null;
  if (latest?.body === body) return latest.id;

  const written = latest
    ? await api('issues/comments/' + latest.id, 'PATCH', { body })
    : await api('issues/' + number + '/comments', 'POST', { body });
  assert(Number.isSafeInteger(written.id) && written.id > 0 && (!latest || written.id === latest.id));

  // A push can still land while this writer holds the lock. Withhold the
  // summary and annotations, and retire only our own exact stale result.
  if (!await current()) {
    const visible = await ownedComment(number, api);
    if (visible?.id === written.id && visible.body === body) {
      const superseded = [marker, writerStamp(report), '## Contractual · Review superseded', '',
        'The pull request changed while reporting. See the checks for its current revision.'].join('\n');
      await api('issues/comments/' + written.id, 'PATCH', { body: superseded });
    }
    assert.fail('Stale PR after review write');
  }
  return written.id;
}
