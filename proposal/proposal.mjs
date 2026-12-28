import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const branch = 'contractual/version-contracts';
const title = 'Version Contracts';
const marker = '<!-- contractual:version-contracts:v1 -->';
const sha = /^[0-9a-f]{40}$/;
const id = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const version = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9a-zA-Z.+-]+)?$/;
const pending = /^\.contractual\/changesets\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.md$/;
const record = '.contractual/release.json';
export const digest = data => createHash('sha256').update(data).digest('hex');
export class Rejected extends Error {}
export function requireFact(condition, diagnostic) {
  if (!condition) throw new Rejected(diagnostic);
}

// Use the exact committed inputs only. A checkout cannot supply hooks, shell
// commands, tokens or configuration to the CLI via inherited environment.
export const gitEnv = {
  PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0',
};
export function git(args, options = {}) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024,
    env: gitEnv, stdio: ['pipe', 'pipe', 'pipe'], ...options,
  }).trimEnd();
}

export function scheduledCommits(base, run = git) {
  requireFact(sha.test(base) && run(['rev-parse', 'HEAD']) === base &&
    run(['rev-parse', '--is-shallow-repository']) === 'false', 'Expected the exact base with full history');
  const paths = run(['ls-tree', '-rz', '--name-only', base, '--', '.contractual/changesets/']).split('\0');
  const commits = new Set();
  for (const path of paths.filter(p => pending.test(p))) {
    const commit = run(['log', '--first-parent', '-1', '--format=%H', base, '--', path]);
    requireFact(sha.test(commit), 'Unresolved changeset history');
    commits.add(commit);
  }
  return [...commits].sort();
}

const wait = delay => new Promise(resolve => setTimeout(resolve, delay));

export async function landed(api, { repository, target, needsPR }, commits, pause = wait) {
  const facts = [];
  for (const mergeSha of commits) {
    // The association index can lag behind a push. Never interpret an
    // unindexed merge as a direct commit and silently drop the attribution.
    const required = needsPR(mergeSha);
    let matched;
    for (const delay of [0, 1000, 3000, 7000, 15000]) {
      if (delay) await pause(delay);
      const pulls = await api('commits/' + mergeSha + '/pulls?per_page=100');
      requireFact(Array.isArray(pulls) && pulls.length < 100, 'Incomplete PR association list');
      matched = pulls.filter(p => p.merge_commit_sha === mergeSha && p.merged_at);
      requireFact(matched.length <= 1, 'Multiple PRs claim one source');
      if (matched.length || !required) break;
    }
    requireFact(!required || matched.length === 1,
      'Merge ' + mergeSha + ' has no confirmed source PR. Retry after GitHub indexes the merge.');
    if (!matched.length) continue; // Direct commits have no invented association.
    const number = matched[0].number;
    requireFact(Number.isSafeInteger(number) && number > 0, 'Invalid source number');
    const pr = await api('pulls/' + number);
    requireFact(pr.number === number && pr.merged === true && pr.merge_commit_sha === mergeSha &&
      pr.base?.repo?.full_name === repository && pr.base.ref === target && sha.test(pr.head?.sha) &&
      !facts.some(f => f.number === number), 'Invalid source pull request');
    facts.push({ number, mergeSha, headSha: pr.head.sha });
  }
  return facts;
}

// This boundary accepts only proposal files. In particular no workflow,
// credential, tag or package publication operations exist in this adapter.
export function validate(plan, { repository, baseSha, associations }) {
  requireFact(plan?.protocolVersion === 1 && plan.repository === repository &&
    plan.baseSha === baseSha && sha.test(baseSha) && Array.isArray(plan.files) &&
    Array.isArray(plan.contracts) && !plan.errors?.length, 'Unexpected CLI proposal');
  const names = new Set();
  for (const { name, prior, next } of plan.contracts) {
    requireFact(id.test(name) && !names.has(name) && (prior === '' || version.test(prior)) &&
      version.test(next) && prior !== next, 'Unexpected version transition');
    names.add(name);
  }
  const unique = new Set();
  const files = plan.files.map(({ path, content }) => {
    requireFact(typeof path === 'string' && !unique.has(path), 'Duplicate proposal path');
    unique.add(path);
    if (content === null) {
      requireFact(pending.test(path), 'Only reviewed changesets can be consumed');
      return { path, mode: '100644', type: 'blob', sha: null };
    }
    const file = /^\.contractual\/contracts\/([^/]+)\/(version\.json|CHANGELOG\.md|openapi\.(yaml|json)|package\.json)$/.exec(path);
    requireFact((path === record || (file && names.has(file[1]))) &&
      typeof content === 'string' && content.length && !content.includes('\0'), 'Unexpected proposal file');
    return { path, mode: '100644', type: 'blob', content };
  });
  if (!names.size) {
    requireFact(!files.length, 'Empty proposal contains edits');
    return files;
  }
  requireFact(unique.has(record) && files.some(f => f.sha === null), 'Incomplete proposal');
  const data = JSON.parse(files.find(f => f.path === record).content);
  requireFact(data.producer === repository && data.contracts?.length === names.size,
    'Release record belongs to another source');
  for (const { name, prior, next } of plan.contracts) {
    const prefix = '.contractual/contracts/' + name + '/';
    const entry = data.contracts.find(c => c.name === name);
    const v = files.find(f => f.path === prefix + 'version.json');
    requireFact(entry?.version === next && unique.has(prefix + 'CHANGELOG.md'), 'Incomplete contract record');
    if (prior === '') {
      const initial = '.contractual/changesets/initial-' + name + '.md';
      const change = entry.changesets?.[0];
      requireFact(entry.prior === '' && entry.changesets?.length === 1 && change.bump === 'initial' &&
        change.path === initial && files.some(f => f.path === initial && f.sha === null) &&
        !files.some(f => f.path.startsWith(prefix) && f.path !== prefix + 'CHANGELOG.md'),
      'Unexpected initial registration');
    } else {
      requireFact(v && JSON.parse(v.content).version === next && entry.prior !== '' &&
        !entry.changesets?.some(change => change.bump === 'initial'), 'Incomplete version transition');
    }
    for (const source of entry.sources ?? []) {
      requireFact(associations.some(a => a.number === source.number &&
        a.mergeSha === source.mergeSha && a.headSha === source.headSha), 'Unverified PR association');
    }
  }
  return files;
}

// Reconstruct the entire expected tree with Git plumbing, using an isolated
// index and object directory. No checkout edits, staged files or refs survive.
export function expectedTree(baseSha, files, run = git) {
  requireFact(sha.test(baseSha), 'Invalid base commit');
  const dir = mkdtempSync(join(tmpdir(), 'contractual-tree-'));
  try {
    const db = join(dir, 'objects');
    mkdirSync(db);
    const env = {
      ...gitEnv, GIT_INDEX_FILE: join(dir, 'index'), GIT_OBJECT_DIRECTORY: db,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: run(['rev-parse', '--path-format=absolute', '--git-path', 'objects']),
    };
    run(['read-tree', baseSha], { env });
    const entries = [];
    for (const { path, content } of files) {
      const old = run(['ls-tree', baseSha, '--', path]);
      requireFact(old ? old.startsWith('100644 blob ') : content !== undefined, 'Invalid file at base');
      const blob = content === undefined ? '0 ' + '0'.repeat(40)
        : '100644 ' + run(['hash-object', '-w', '--stdin'], { input: content, env });
      entries.push(blob + '\t' + path);
    }
    run(['update-index', '--index-info'], { input: entries.join('\n') + '\n', env });
    return run(['write-tree'], { env });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function render(plan) {
  const repo = 'https://github.com/' + plan.repository;
  const tick = String.fromCharCode(96);
  const link = repo + '/blob/' + branch + '/' + record;
  const data = JSON.parse(plan.files.find(f => f.path === record).content);
  return [
    marker, '## Version Contracts', '',
    'Prepared from [' + plan.baseSha.slice(0, 8) + '](' + repo + '/commit/' + plan.baseSha + ').',
    '', '| Contract | Last approved | Proposed | Source PRs |', '| --- | --- | --- | --- |',
    ...plan.contracts.map(c => {
      const sources = data.contracts.find(d => d.name === c.name).sources ?? [];
      const links = sources.map(s => '[#' + s.number + '](' + repo + '/pull/' + s.number + ')');
      return '| ' + tick + c.name + tick + ' | ' + (c.prior || 'New contract') + ' | ' + c.next + ' | ' + (links.join(', ') || '—') + ' |';
    }),
    '', 'Review the changelogs and [proposed release record](' + link + ') before approval.',
    'This workflow only prepares the proposal. It does not publish artifacts or create tags.',
  ].join('\n');
}

function signedMessage(baseSha, tree, bodyHash) {
  return ['chore: version contracts', '', 'Contractual-Proposal: v1', 'Contractual-Base: ' + baseSha,
    'Contractual-Tree: ' + tree, 'Contractual-Body: ' + bodyHash].join('\n');
}

export const message = (baseSha, tree, body) => signedMessage(baseSha, tree, digest(body));
const canonical = body => (body || '').replaceAll('\r\n', '\n').trimEnd();
const proposalRef = 'git/ref/heads/' + branch;
const refHead = ref => ref ? ref.object.sha : null;

async function liveBase(api, { target, baseSha }) {
  const ref = await api('git/ref/heads/' + target);
  requireFact(ref.object.sha === baseSha, 'Default branch moved. Recompute on the new tip.');
}

async function guard(api, context, expected) {
  await liveBase(api, context);
  const current = await api(proposalRef, 'GET', undefined, true);
  requireFact(refHead(current) === expected, 'Proposal branch changed during review');
}

const actionsBot = user => user?.login === 'github-actions[bot]' && user.id === 41898282 && user.type === 'Bot';

// GitHub can sign an Actions-authored Git Data API commit as its web-flow
// identity. This identifies the signer only. The author must still be Actions.
function trustedCommitter(c) {
  const signer = c.committer;
  return actionsBot(signer) ||
    (signer?.login === 'web-flow' && signer.id === 19864447 && signer.type === 'User' &&
      c.commit.committer?.name === 'GitHub' && c.commit.committer?.email === 'noreply@github.com');
}

export async function owned(api, tip, context) {
  const c = await api('commits/' + tip);
  const base = c.parents?.[0]?.sha;
  const tree = c.commit?.tree?.sha;
  const bodyHash = c.commit?.message?.trimEnd().split('Contractual-Body: ')[1];
  requireFact(c.sha === tip && sha.test(base) && sha.test(tree) &&
    actionsBot(c.author) && trustedCommitter(c) &&
    c.commit.verification?.verified === true && c.commit.verification.reason === 'valid' &&
    /^[0-9a-f]{64}$/.test(bodyHash) &&
    c.commit.message.trimEnd() === signedMessage(base, tree, bodyHash) && [1, 2].includes(c.parents.length),
    'Proposal branch contains manual or unverified edits. Inspect before retrying.');
  requireFact(context.isAncestor(base), 'Proposal source is no longer on the default branch');
  return { base, tree, bodyHash, previous: c.parents[1]?.sha };
}

// PR responses can cache both SHAs. Read Git refs directly for freshness.
function sameProposal(pr, context) {
  return pr.state === 'open' && pr.user?.login === 'github-actions[bot]' && pr.user.type === 'Bot' &&
    pr.head?.repo?.full_name === context.repository && pr.head.ref === branch &&
    pr.base?.repo?.full_name === context.repository && pr.base.ref === context.target;
}

async function existing(api, context, tip, previous) {
  const owner = context.repository.split('/')[0];
  // One branch is reused across releases. Read all pages oldest first so
  // new proposals do not displace entries we already checked.
  const head = encodeURIComponent(owner + ':' + branch);
  const seen = new Set();
  let pr;
  let closed = false;
  for (let page = 1; ; page++) {
    const rows = await api('pulls?state=all&head=' + head + '&sort=created&direction=asc&per_page=100&page=' + page);
    requireFact(Array.isArray(rows) && rows.length <= 100, 'Incomplete proposal history');
    for (const row of rows) {
      requireFact(Number.isSafeInteger(row.number) && row.number > 0 && !seen.has(row.number) &&
        ['open', 'closed'].includes(row.state), 'Ambiguous proposal history');
      seen.add(row.number);
      if (row.state === 'open') {
        requireFact(!pr, 'Ambiguous proposal history');
        pr = row;
      } else if (row.head.sha === tip && !row.merged_at) closed = true;
    }
    if (rows.length < 100) break;
  }
  if (!pr) {
    requireFact(!closed, 'Proposal was closed without approval');
    return null;
  }
  requireFact(tip && sameProposal(pr, context) && pr.title === title, 'Unexpected open proposal');
  const hash = digest(canonical(pr.body));
  if (hash !== previous.bodyHash) {
    // A prior run may have advanced the ref but failed to refresh the PR.
    requireFact(previous.previous && (await owned(api, previous.previous, context)).bodyHash === hash,
      'Preserving manually edited proposal description');
  }
  return pr;
}

export async function apply(api, context, plan, files, tree) {
  const { baseSha, phase } = context;
  requireFact(['propose', 'plan', 'verify'].includes(phase), 'Invalid proposal phase');
  await liveBase(api, context);
  if (phase === 'plan') return { changed: false };
  const ref = await api(proposalRef, 'GET', undefined, true);
  let tip = refHead(ref);
  const previous = tip ? await owned(api, tip, context) : null;
  if (phase === 'verify') {
    const pr = await api('pulls/' + context.number);
    requireFact(pr.number === context.number && files.length && tip === context.headSha && sameProposal(pr, context) &&
      previous?.base === baseSha && previous.tree === tree, 'Proposal differs from the current plan');
    requireFact(pr.title === title && digest(canonical(pr.body)) === previous.bodyHash &&
      previous.bodyHash === digest(render(plan)), 'Proposal description differs from the signed plan');
    await guard(api, context, tip);
    return { number: pr.number, tip, changed: false };
  }
  const pr = await existing(api, context, tip, previous);
  if (!files.length) {
    requireFact(!pr, 'No pending edits remain. Review the existing proposal manually.');
    return { changed: false };
  }
  const body = render(plan);
  let changed = false;
  if (previous?.base !== baseSha || previous.tree !== tree) {
    const base = await api('git/commits/' + baseSha);
    const built = await api('git/trees', 'POST', { base_tree: base.tree.sha, tree: files });
    requireFact(built.sha === tree, 'GitHub tree differs from the local reviewed plan');
    const commit = await api('git/commits', 'POST', {
      message: message(baseSha, tree, body), tree, parents: tip ? [baseSha, tip] : [baseSha],
    });
    requireFact(sha.test(commit.sha) && commit.tree.sha === tree &&
      commit.verification?.verified === true, 'GitHub did not sign the proposal commit');
    const created = await owned(api, commit.sha, context);
    requireFact(created.tree === tree && created.base === baseSha && created.bodyHash === digest(body) &&
      (created.previous || null) === tip, 'Wrong proposal commit parents or tree');
    await guard(api, context, tip);
    if (tip) {
      await api('git/refs/heads/' + branch, 'PATCH', { sha: commit.sha, force: false });
    } else {
      await api('git/refs', 'POST', { ref: 'refs/heads/' + branch, sha: commit.sha });
    }
    changed = true;
    tip = commit.sha;
  } else {
    requireFact(previous.bodyHash === digest(body), 'The pinned proposal rendering changed');
  }
  await guard(api, context, tip);
  let number = pr?.number;
  if (!pr) {
    const opened = await api('pulls', 'POST', { title, head: branch, base: context.target, body });
    requireFact(sameProposal(opened, context), 'Unexpected proposal author or target');
    number = opened.number;
    changed = true;
  } else if (canonical(pr.body) !== body) {
    const live = await api('pulls/' + number);
    requireFact(sameProposal(live, context) && live.title === title &&
      canonical(live.body) === canonical(pr.body), 'Proposal was edited during update');
    await api('pulls/' + number, 'PATCH', { body });
    changed = true;
  }
  requireFact(Number.isSafeInteger(number) && number > 0, 'Invalid proposal number');
  await guard(api, context, tip);
  return { number, tip, changed };
}
