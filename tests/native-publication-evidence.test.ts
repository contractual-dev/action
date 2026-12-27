import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from '../proposal/proposal.mjs';
import { confirmSelection, emitEvidence, workflowRun } from '../publish/evidence.mjs';
import { invoke, validateReport } from '../publish/publish.mjs';

const approvalSha = 'c'.repeat(40);
const words = 'clear-blue-sky';
const releaseId = approvalSha.slice(0, 7) + '-' + words;
const repository = 'acme/contracts';
const payments = { name: 'payments', npm: { name: '@acme/payments' }, digest: '1'.repeat(64), version: '3.0.0' };
const orders = { name: 'orders', npm: { name: '@acme/orders' }, digest: '2'.repeat(64), version: '1.8.3' };
const plan = {
  release: { producer: repository, words, contracts: [payments, orders] },
  request: { repository, approvalSha, branch: 'main' },
};
const event = { repository, approvalSha, push: true, readOnly: false };
const token = 'not-for-disclosure';
const receipt = (pkg: typeof payments, uploaded: boolean, ok: boolean) => ({
  contract: pkg.name, package: pkg.npm.name, digest: pkg.digest, version: pkg.version,
  verified: ok, status: ok ? 'verified' : 'unresolved', attempted: uploaded || !ok, uploaded,
  extra: token, evidence: { password: token, metadataStatus: 200 },
});
const report = (receipts: ReturnType<typeof receipt>[]) => ({
  protocolVersion: 1, repository, approvalSha, releaseId, receipts,
});
const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function prepare() {
  const temp = mkdtempSync(join(tmpdir(), 'native-publication-'));
  const workspace = join(temp, 'repo');
  mkdirSync(workspace);
  scratch.push(temp);
  const env = {
    GITHUB_RUN_ID: '391', GITHUB_RUN_ATTEMPT: '2', RUNNER_TEMP: temp, GITHUB_WORKSPACE: workspace,
  };
  const evidence = workflowRun(env, event);
  const outputs: Record<string, string> = {};
  const summaries: string[] = [];
  function emit(result: unknown) {
    emitEvidence(evidence, 19, result, (key: string, value: string) => outputs[key] = value,
      (line: string) => summaries.push(line), token);
    const raw = readFileSync(evidence.path, 'utf8');
    expect(raw + JSON.stringify(outputs) + summaries.join('')).not.toContain(token);
    expect(outputs['report-path']).toBe(evidence.path);
    expect(statSync(evidence.path).mode & 0o777).toBe(0o600);
    return JSON.parse(raw);
  }
  function fail(result: unknown) {
    const cli = join(temp, 'cli');
    const file = '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(JSON.stringify(result)) +
      '); console.error("publication-incomplete"); process.exitCode=1;\n';
    writeFileSync(cli, file, { mode: 0o700 });
    try {
      invoke(plan, { cli, temp, workspace, core: approvalSha, expected: digest(file), initial: '', token });
    } catch (error) {
      expect(String(error)).not.toContain(token);
      expect(String(error)).toContain('publication-incomplete');
      return (error as { incomplete?: unknown }).incomplete;
    }
    throw new Error('The native process failure must propagate');
  }
  return { env, emit, fail, outputs };
}

describe('native publish job', () => {
  it('requires both matching selectors for a manual write while allowing read-only replay', async () => {
    await confirmSelection(event, plan, '', '');
    const manual = { ...event, push: false };
    await expect(confirmSelection(manual, plan, '', approvalSha)).rejects.toThrow(/needs/);
    await expect(confirmSelection(manual, plan, releaseId, '')).rejects.toThrow(/needs/);
    await expect(confirmSelection(manual, plan, releaseId + 'x', approvalSha)).rejects.toThrow(/match/);
    await confirmSelection(manual, plan, releaseId, approvalSha);
    await confirmSelection({ ...manual, readOnly: true }, plan, '', approvalSha);
  });

  it('retains verified members from failed native delivery while failing the job', () => {
    const { emit, fail, outputs } = prepare();
    const response = report([receipt(payments, true, true), receipt(orders, false, false)]);
    expect(() => validateReport(response, plan)).toThrow();
    const result = emit(fail(response));
    expect(result).toMatchObject({
      status: 'partial', runId: 391, attempt: 2, approvalSha, sourceSha: approvalSha, releaseId, repository,
      deliveries: [{ verified: true, newlyUploaded: true }, { verified: false, error: 'unresolved' }],
    });
    expect(outputs).toMatchObject({ status: 'partial', 'publish-status': 'partial', published: 'true' });
    expect(JSON.parse(outputs['published-packages'])).toEqual([{ name: '@acme/payments', version: '3.0.0' }]);
    expect(() => emit(fail(response))).toThrow(/EEXIST/);
  });

  it('drops incomplete, contradictory or misbound CLI reports instead of claiming partial success', () => {
    const { fail } = prepare();
    const paid = receipt(payments, true, true);
    const unresolved = receipt(orders, false, false);
    for (const wrong of [
      report([paid]), report([paid, paid]), report([paid, receipt(orders, false, true)]),
      report([paid, { ...unresolved, uploaded: true }]),
      { ...report([paid, unresolved]), approvalSha: 'a'.repeat(40) },
      report([paid, { ...unresolved, digest: 'f'.repeat(64) }]),
    ]) expect(fail(wrong)).toBeUndefined();
  });

  it('distinguishes a repair from a no-write replay and fails on untrusted output destinations', () => {
    for (const newOrders of [true, false]) {
      const { emit, outputs, env } = prepare();
      const value = report([receipt(payments, false, true), receipt(orders, newOrders, true)]);
      expect(emit(validateReport(value, plan)).status).toBe('complete');
      expect(outputs.status).toBe('verified');
      expect(outputs.published).toBe(String(newOrders));
      expect(JSON.parse(outputs['published-packages'])).toEqual(newOrders ? [{ name: '@acme/orders', version: '1.8.3' }] : []);
      expect(() => workflowRun({ ...env, GITHUB_RUN_ID: '0' }, event)).toThrow();
      expect(() => workflowRun({ ...env, RUNNER_TEMP: env.GITHUB_WORKSPACE }, event)).toThrow();
    }
  });
});
