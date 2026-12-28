import { requireFact } from '../proposal/proposal.mjs';

// Fixed origins only. Ignore all response-provided URLs, including upload
// templates and pagination links. No token is forwarded across a redirect.
export function github(repository, token, request = fetch) {
  requireFact(token && /^[\w.-]+\/[\w.-]+$/.test(repository) &&
    !repository.split('/').some(s => ['.', '..'].includes(s)), 'Require GitHub authorization');
  return async (path, { method = 'GET', body, optional = false } = {}) => {
    const upload = Buffer.isBuffer(body);
    requireFact(!upload || (method === 'POST' && /^releases\/\d+\/assets\?name=[\w.+-]+\.tgz$/.test(path)),
      'Invalid attachment route');
    const root = 'https://' + (upload ? 'uploads' : 'api') + '.github.com/repos/' + repository;
    const url = new URL(root + (path ? '/' + path : ''));
    requireFact(url.href === root || url.href.startsWith(root + '/'), 'Invalid GitHub API path');
    const response = await request(url.href, {
      method, redirect: 'error', signal: AbortSignal.timeout(60000),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
        'Content-Type': upload ? 'application/octet-stream' : 'application/json' },
      body: upload ? body : JSON.stringify(body),
    });
    if (response.status === 404 && optional && method === 'GET') return null;
    requireFact(response.ok, 'GitHub operation failed. Recheck state before retrying.');
    return response.json();
  };
}

export async function list(api, path) {
  const all = [];
  for (let page = 1; page <= 100; page++) {
    const rows = await api(path + '?per_page=100&page=' + page);
    requireFact(Array.isArray(rows) && rows.length <= 100, 'Invalid GitHub response');
    all.push(...rows);
    if (rows.length < 100) return all;
  }
  requireFact(false, 'Cannot safely reconcile a truncated list');
}

export function generatedBlock(body, key, required) {
  if (typeof body !== 'string') return false;
  const open = '<!-- contractual:' + key + ' -->';
  const close = '<!-- /contractual:' + key + ' -->';
  const i = body.indexOf(open);
  const j = body.indexOf(close);
  if (!required && i < 0 && j < 0) return true;
  return i >= 0 && j > i && i === body.lastIndexOf(open) && j === body.lastIndexOf(close);
}
