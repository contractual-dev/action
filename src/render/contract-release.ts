import { validSha } from '../github/approvals.js';
import type { PackageRef } from '../modes/publication-types.js';
import type { SourcePR } from '../runtime/contractual.js';
import { literal } from './pr-evidence.js';

interface Change {
  path: string;
  summary: string;
  bump: string;
  mergeSha?: string;
}

export interface ApprovedPackage extends PackageRef {
  contract?: string;
  disclose?: boolean;
  prior?: string;
  type?: string;
  changesets?: Change[];
}

export interface ReleaseEntry {
  pkg: ApprovedPackage;
  contract: string;
  sources: SourcePR[];
  verified: boolean;
  download: string;
}

// GitHub renders the signed summaries as prose. Keep Markdown, mentions and
// block delimiters in changeset text from becoming instructions to GitHub.
function prose(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/@/g, '&#64;').replace(/([\\`*_~[\]|#])/g, '\\$1');
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

function displayName(contract: string): string {
  return contract.split(/[-_.]+/).map(word => word.toLowerCase() === 'api' ? 'API' : capitalize(word)).join(' ');
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function title(entries: ReleaseEntry[]): string {
  const labels = entries.map(e => displayName(e.contract).replace(/ API$/, ''));
  const distinct = new Set(labels).size === labels.length;
  const names = entries.map(({ contract, pkg }, i) => (distinct ? labels[i] : contract) + ' ' + pkg.version);
  const name = names.length === 1 ? names[0] : names.length === 2 ? names.join(' and ') :
    names.slice(0, -1).join(', ') + ', and ' + names.at(-1);
  return name.length <= 120 ? name : entries.length + (entries.length === 1 ? ' contract' : ' contracts') + ' updated';
}

function section(entry: ReleaseEntry, root: string): string {
  const { pkg, contract, verified, download, sources } = entry;
  const changes = [...(pkg.changesets ?? [])].sort((a, b) => compare(a.path, b.path));
  const bump = ['major', 'minor', 'patch'].find(level => changes.some(c => c.bump === level));
  const kind = pkg.type === 'openapi' ? 'OpenAPI' : pkg.type === 'json-schema' ? 'JSON Schema' : undefined;
  const version = pkg.prior ? pkg.prior + ' → ' + pkg.version : pkg.version;
  const detail = [`**${version}**`, bump && capitalize(bump), kind].filter(Boolean).join(' · ');
  const bullets = changes.map(change => {
    const numbers = sources.filter(s => validSha(s.landedSha) && s.landedSha === change.mergeSha)
      .map(s => s.number).filter(n => Number.isSafeInteger(n) && n > 0);
    const links = [...new Set(numbers)].sort((a, b) => a - b).map(n => ` [#${n}](${root}/pull/${n})`);
    return '- ' + prose(change.summary) + links.join('');
  });
  const spec = pkg.name + '@' + pkg.version;
  const delivery = verified ? literal('npm install ' + spec) + ' · Registry verified' :
    literal(spec) + ' · Registry unresolved';
  return ['## ' + displayName(contract), detail, bullets.join('\n'), delivery + ' · ' + download]
    .filter(Boolean).join('\n\n');
}

/** Only approved, visible members reach this renderer. Delivery evidence
 * affects availability independently of the approved versions and prose. */
export function renderRelease(entries: ReleaseEntry[], repository: string, versionPR?: string) {
  const ordered = [...entries].sort((a, b) => compare(a.contract, b.contract));
  const root = 'https://github.com/' + repository;
  const sections = ordered.map(entry => section(entry, root));
  const prefix = root + '/pull/';
  const number = versionPR?.startsWith(prefix) && versionPR.slice(prefix.length);
  if (number && /^[1-9]\d*$/.test(number)) sections.push(`Approved in [Version Contracts #${number}](${versionPR}).`);
  return { name: title(ordered), notes: sections.join('\n\n') };
}
