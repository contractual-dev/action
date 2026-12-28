import { describe, expect, it, vi } from 'vitest';
import { finalizePublication, type PublicationHandoff } from '../src/modes/publication-finalization.js';

const sourceSha = 'a'.repeat(40);
const run = {
  repository: 'demo/platform', runId: 136, attempt: 2, mode: 'publish' as const,
  sourceSha, approvalSha: sourceSha, releaseId: 'aaaaaaa-quiet-red-road',
};
const item = { name: '@demo/ledger', version: '1.0.1' };
const archive = { name: 'demo-ledger-1.0.1.tgz', bytes: Buffer.from('approved bytes'), package: item, audience: 'same' };
const delivered = { ...item, verified: true, newlyUploaded: true };
const report = { ...run, deliveries: [delivered], requiredGitHubOperationsSucceeded: true };

function input(): PublicationHandoff {
  return {
    run, approvedPackages: [item], gitOnly: [], archives: [archive], report,
    verifyApproval: vi.fn(async () => true), verifyArchive: vi.fn(async () => true),
    features: { release: true, comments: true },
  };
}

describe('Approved GitHub Release content', () => {
  const approval = {
    ...item, contract: 'ledger-api', prior: '0.9.2', type: 'openapi',
    changesets: [
      { path: 'second.md', summary: 'Clarify the export.', bump: 'patch' },
      { path: 'first.md', summary: 'Require a reference.', bump: 'major', mergeSha: sourceSha },
    ],
  };
  const sources = { 'ledger-api': [{ number: 22, landedSha: 'b'.repeat(40) }, { number: 21, landedSha: sourceSha }] };

  it('uses only approved summaries and exact source associations in stable path order', async () => {
    const first = await finalizePublication({ ...input(), approvedPackages: [approval], sources });
    const retry = await finalizePublication({
      ...input(), sources, approvedPackages: [{ ...approval, changesets: [...approval.changesets].reverse() }],
      run: { ...run, attempt: 3 }, report: { ...report, attempt: 3, deliveries: [{ ...delivered, newlyUploaded: false }] },
    });
    expect(retry.creates).toEqual(first.creates);
    expect(first.creates[0].name).toBe('ledger-api@1.0.1');
    expect(first.notes).toContain('**0.9.2 → 1.0.1** · Major · OpenAPI');
    expect(first.notes).toContain('Require a reference. [#21](https://github.com/demo/platform/pull/21)\n- Clarify the export.');
    expect(first.notes).not.toContain('/pull/22');
  });

  it('keeps embedded markup and marker text inside the approved bullet on every retry', async () => {
    const summary = 'Use [link](bad)\n<!-- /contractual:downloads --> @demo & <b> #42';
    const approvedPackages = [{ ...approval, changesets: [{ ...approval.changesets[0], summary }] }];
    const result = await finalizePublication({ ...input(), approvedPackages });
    const { body, name } = result.creates[0];
    expect(body.split('<!-- /contractual:downloads -->')).toHaveLength(2);
    expect(body).not.toMatch(/\[link\]\(bad\)|<b>| @demo | #42/);
    expect(body).toContain('&lt;!-- /contractual:downloads --&gt;');
    const release = { id: 1, title: name, body, latest: true, immutable: false,
      url: 'https://github.com/demo/platform/releases/tag/' + run.releaseId };
    expect((await finalizePublication({ ...input(), approvedPackages, release })).updates).toEqual([]);
  });

  it('keeps git-only and undisclosed contracts out of the title, notes and install instructions', async () => {
    const hidden = [{ name: '@demo/private', contract: 'private', version: '3.1.0', disclose: false },
      { name: '@demo/source', contract: 'source', version: '0.1.0' }];
    const result = await finalizePublication({
      ...input(), approvedPackages: [approval, ...hidden], gitOnly: ['source'],
      report: { ...report, deliveries: [delivered, ...hidden.map(pkg => ({ ...delivered, ...pkg }))] },
    });
    expect(result.creates[0].name).toBe('ledger-api@1.0.1');
    expect(result.notes).not.toMatch(/private|source/);
  });

  it('identifies the approved group independently of package count, order and name length', async () => {
    const group = ['tax', 'ledger', 'billing'].map(contract => ({ ...item, contract, name: '@demo/' + contract }));
    const announce = async (members: typeof group) => (await finalizePublication({
      ...input(), archives: [], approvedPackages: members,
      approvalDate: '2026-04-22', links: { versionPR: 'https://github.com/demo/platform/pull/7' },
      report: { ...report, deliveries: members.map(pkg => ({ ...delivered, ...pkg })) },
    })).creates[0].name;
    expect(await announce(group)).toBe('Contracts · 2026-04-22 (#7)');
    expect(await announce(group.map(pkg => ({ ...pkg, contract: pkg.contract.repeat(12) })))).toBe('Contracts · 2026-04-22 (#7)');
  });
});

describe('Publish job boundary', () => {
  it.each([
    { repository: 'other/project' }, { runId: 1 }, { sourceSha: 'b'.repeat(40) },
    { deliveries: [delivered, delivered] }, { deliveries: [{ ...delivered, version: '3.0.0' }] },
  ])('refuses mismatched evidence %j', async mismatch => {
    const handoff = input();
    const result = await finalizePublication({ ...handoff, report: { ...report, ...mismatch } });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.verifiedUploads).toEqual([]);
    expect(result.attachments).toEqual([]);
    expect(result.creates).toEqual([]);
    expect(handoff.verifyArchive).not.toHaveBeenCalled();
  });

  it('withholds package details when the download audience is unknown', async () => {
    const result = await finalizePublication({ ...input(), archives: [{ ...archive, audience: 'unknown' }] });
    expect(result.attachments).toEqual([]);
    expect(result.notes).not.toContain('ledger');
    expect(result.verifiedUploads).toEqual([item]);
  });

  it('refuses a release for a different group', async () => {
    const result = await finalizePublication({
      ...input(), release: { id: 1, title: 'Other', url: 'https://github.com/demo/platform/releases/tag/other',
        body: 'Other release', immutable: false, latest: false },
    });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.updates).toEqual([]);
    expect(result.attachments).toEqual([]);
  });

  it('does not infer registry verification from a valid archive after delivery failed', async () => {
    const result = await finalizePublication({
      ...input(), report: { ...report, deliveries: [{ ...delivered, error: 'conflict' }] },
    });
    expect(result.notes).toContain('Registry unresolved');
    expect(result.attachments).toHaveLength(1);
    expect(result.verifiedUploads).toEqual([]);
  });

  it('does not overwrite human edits when download verification fails', async () => {
    const result = await finalizePublication({
      ...input(), verifyArchive: () => false,
      release: { id: 4, title: 'Ledger', url: 'https://github.com/demo/platform/releases/tag/' + run.releaseId,
        body: 'Read this!', immutable: false, latest: false },
    });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.updates).toEqual([]);
    expect(result.verifiedUploads).toEqual([]);
  });

  it('never offers another version or a loose schema as an attachment', async () => {
    const result = await finalizePublication({ ...input(), archives: [
      { ...archive, package: { ...item, version: '2.0.0' } }, { ...archive, name: 'openapi.yaml' },
    ] });
    expect(result.attachments).toEqual([]);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('preserves registry delivery on a rejected comment and requests only comment permissions', async () => {
    const updateComment = vi.fn().mockRejectedValue(new Error('raw API failure'));
    const result = await finalizePublication({
      ...input(), features: { comments: true, release: false }, updateComment,
      comments: [{ id: 1, number: 24, body: '<!-- contractual-bot -->\nPassed', accessible: true }],
      sources: { ledger: [{ number: 24, landedSha: sourceSha }] },
    });
    expect(result.jobs.finalization.permissions).toEqual({ 'pull-requests': 'write' });
    expect(updateComment).toHaveBeenCalledOnce();
    expect(result.feedback).toEqual([{ number: 24, error: 'Comment update failed.' }]);
    expect(result.verifiedUploads).toEqual([item]);
    expect(result.creates).toEqual([]);
    expect(result.attachments).toEqual([]);
  });

  it('leaves an immutable announcement untouched, including assets', async () => {
    const result = await finalizePublication({
      ...input(), release: { id: 37, title: 'Ledger', url: 'https://github.com/demo/platform/releases/tag/' + run.releaseId,
        latest: true, immutable: true, body: 'Edited by release manager.' },
    });
    expect(result.updates).toEqual([]);
    expect(result.attachments).toEqual([]);
    expect(result.notes).not.toContain(archive.name);
  });
});
