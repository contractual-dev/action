import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { digest, input, output, temporary } from './context.mjs';
import { upsert } from './report.mjs';

export function readReport({ core, event }) {
  const path = temporary(input('report'));
  const bytes = readFileSync(path);
  assert.equal(digest(bytes), input('report-sha256'), 'Report changed during transfer');
  const report = JSON.parse(bytes);
  assert.equal(report.reportVersion, 1);
  assert.equal(report.build.core, core);
  assert.equal(typeof report.strict, 'boolean');
  assert.equal(report.sourceSha, event.headSha);
  assert.equal(report.version, '1');
  assert.equal(report.mode, 'pr-check');
  for (const key of Object.keys(event)) assert.equal(report[key], event[key], 'Report belongs to another event');
  const artifact = input('artifact-url');
  const { repository } = event;
  const prefix = 'https://github.com/' + repository + '/actions/runs/' + event.runId + '/artifacts/';
  assert(artifact.startsWith(prefix) && /^\d+$/.test(artifact.slice(prefix.length)));
  return { report, artifact };
}

export async function postComment({ pr, event }, { report, artifact }) {
  if (pr.head.repo?.full_name !== event.repository) return;
  const repository = event.repository;
  const token = input('github-token');
  assert(token, 'Missing comment token');
  const api = async (endpoint, method = 'GET', data) => {
    const response = await fetch('https://api.github.com/repos/' + repository + '/' + endpoint, {
      method, redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
    });
    if (response.status === 404 && method === 'GET' && endpoint.startsWith('git/ref/heads/')) return null;
    if (!response.ok) throw new Error('GitHub HTTP ' + response.status);
    return response.json();
  };
  const id = await upsert(report, artifact, api, { base: pr.base.ref, head: pr.head.ref });
  if (id !== null) {
    assert(Number.isSafeInteger(id));
    console.log('Contractual review comment ' + id);
    output('comment-id', id);
  }
}
