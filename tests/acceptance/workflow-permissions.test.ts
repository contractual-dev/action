import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { it, expect } from 'vitest';

type Job = {
  permissions: Record<string, string>;
  steps: { uses?: string; if?: string; with?: Record<string, string>; id?: string }[];
  needs?: string;
  if?: string;
};

function workflow(name: string) {
  const source = readFileSync(new URL('../../.github/workflows/' + name + '.yml', import.meta.url), 'utf8');
  const { on, jobs, permissions } = parse(source);
  expect(Object.keys(on)).toEqual(['workflow_call']);
  expect(permissions).toEqual({});
  return jobs as Record<string, Job>;
}

function writers(jobs: Record<string, Job>) {
  const grants: Record<string, string[]> = {};
  for (const [name, job] of Object.entries(jobs)) {
    for (const [permission, level] of Object.entries(job.permissions)) {
      if (level === 'write') (grants[name] ??= []).push(permission);
    }
    for (const step of job.steps.filter(s => s.uses?.startsWith('actions/checkout@'))) {
      expect(step.with).toMatchObject({ 'persist-credentials': false, 'fetch-depth': 0 });
    }
  }
  return grants;
}

function operation(job: Job, name: string) {
  const step = job.steps.find(s => s.uses?.startsWith('contractual-dev/action/' + name + '@'));
  expect(step, name).toBeDefined();
  return step!;
}

it('runs all nine workspace Actions at one immutable revision across reusable workflows', () => {
  const revisions = new Set<string>();
  const paths = new Set<string>();
  for (const file of ['contract-check', 'version-contracts', 'publish-contracts']) {
    for (const job of Object.values(workflow(file))) {
      for (const { uses } of job.steps) {
        if (!uses?.startsWith('contractual-dev/action/')) continue;
        const ref = /^contractual-dev\/action\/([a-z]+)@([a-f0-9]{40})$/.exec(uses);
        expect(ref, uses).not.toBeNull();
        paths.add(ref![1]);
        revisions.add(ref![2]);
      }
    }
  }
  expect([...paths].sort()).toEqual([
    'check', 'comment', 'notify', 'plan', 'propose', 'publish', 'release', 'setup', 'verify',
  ]);
  expect(revisions.size).toBe(1);
});

it('keeps a failing fork check independent of the optional writer', () => {
  const jobs = workflow('contract-check');
  expect(writers(jobs)).toEqual({ comment: ['pull-requests'] });
  expect(jobs.check.if).toBeUndefined();
  expect(operation(jobs.check, 'check')).not.toHaveProperty('continue-on-error');
  expect(jobs.check.steps.find(s => s.uses?.startsWith('actions/upload-artifact@'))?.if).toContain('!cancelled()');
  expect(jobs.comment.needs).toBe('check');
  expect(jobs.comment.if).toContain('!cancelled()');
  expect(jobs.comment.if).toContain('head.repo.full_name == github.repository');
  expect(jobs.comment.steps.some(s => s.uses?.startsWith('actions/checkout@'))).toBe(false);
  expect(operation(jobs.comment, 'comment').with?.['report-sha256']).toContain('needs.check.outputs.digest');
});

it('limits proposal writes to a pending plan and verifies reused proposals too', () => {
  const jobs = workflow('version-contracts');
  expect(writers(jobs)).toEqual({ propose: ['contents', 'pull-requests'] });
  for (const name of ['plan', 'propose', 'verify']) operation(jobs[name], name);
  expect(jobs.propose.if).toContain('needs.plan.outputs.pending');
  expect(jobs.verify.if).toContain('proposal-sha');
  expect(jobs.verify.if).not.toContain('changed');
  expect(operation(jobs.verify, 'verify').with?.['proposal-sha']).toContain('needs.propose.outputs.proposal-sha');
});

it('separates package writes from both optional GitHub effects and transfers verified evidence on failure', () => {
  const jobs = workflow('publish-contracts');
  expect(writers(jobs)).toEqual({ publish: ['packages'], release: ['contents'], notify: ['pull-requests'] });
  expect(operation(jobs.publish, 'publish')).not.toHaveProperty('continue-on-error');
  for (const name of ['release', 'notify']) {
    const job = jobs[name];
    expect(job.permissions.packages).toBe('read');
    expect(job.needs).toBe('publish');
    expect(job.if).toContain('!cancelled()');
    expect(job.if).toContain('inputs.' + name);
    const inputs = operation(job, name).with!;
    for (const field of ['approval-sha', 'release-id', 'report-sha256']) {
      expect(inputs[field]).toContain('needs.publish.outputs.' + field);
    }
    expect(inputs['same-audience']).toContain('inputs.same-audience');
  }
});
