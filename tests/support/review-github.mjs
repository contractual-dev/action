// A PR endpoint for the child Action process. Never contact GitHub in these tests.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.env.RUNNER_TEMP;
const { pull_request: pr } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const saved = join(dir, 'comment.json');
globalThis.fetch = async (url, { method, body, headers }) => {
  appendFileSync(join(dir, 'requests'), method + ' ' + url + '\n');
  assert.equal(headers.Authorization, 'Bearer writer');
  const path = new URL(url).pathname;
  const json = data => Response.json(data);
  if (method === 'GET') {
    if (path === '/repos/acme/store/pulls/7') return json(pr);
    if (path === '/repos/acme/store/issues/7/comments')
      return json(existsSync(saved) ? [JSON.parse(readFileSync(saved, 'utf8'))] : []);
    for (const { ref, sha } of [pr.base, pr.head]) {
      if (path === '/repos/acme/store/git/ref/heads/' + ref)
        return json({ ref: 'refs/heads/' + ref, object: { type: 'commit', sha } });
    }
  }
  assert.equal(method, existsSync(saved) ? 'PATCH' : 'POST');
  assert.equal(path, method === 'POST' ? '/repos/acme/store/issues/7/comments' : '/repos/acme/store/issues/comments/91');
  const comment = { ...JSON.parse(body), id: 91, user: { type: 'Bot', login: 'github-actions[bot]' } };
  writeFileSync(saved, JSON.stringify(comment));
  return json(comment);
};
