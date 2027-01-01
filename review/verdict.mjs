import { appendFileSync } from 'node:fs';
import { env } from './context.mjs';
import { groups } from './report.mjs';

const escape = text => String(text).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

function summary(report) {
  const status = report.errors.length ? 'Comparison incomplete' : report.failed ? 'Check failed' : 'Check passed';
  const lines = ['## Contractual · ' + status, '', 'Revision `' + report.headSha + '`', ''];
  for (const { scope, code, remedy } of report.errors) lines.push('- ' + scope + ' · ' + code + ' · ' + remedy);
  if (report.contracts.length) {
    if (!report.strict) lines.push('PR breaks are advisory. Changeset coverage is still required.', '');
    lines.push('| Contract | PR break | Cumulative break | Minimum bump | Changeset |',
      '| --- | --- | --- | --- | --- |');
    const flag = value => value ? 'Yes' : 'No';
    for (const c of report.contracts) {
      lines.push('| `' + c.name + '` | ' + flag(c.prBreaking) + ' | ' +
        (c.status === 'initial' ? 'New' : flag(c.cumulativeBreaking)) + ' | `' +
        c.minimum.replace(/[^a-z-]/g, '') + '` | ' + c.status + ' |');
    }
  }
  return lines.join('\n');
}

export function enforce(report, markdown = summary(report), incompleteExit = 2) {
  appendFileSync(env.GITHUB_STEP_SUMMARY, markdown + '\n');
  console.log('has-pr-breaking=' + report.hasPrBreaking + ' has-breaking=' + report.hasBreaking);
  for (const annotation of groups(report)) {
    console.log('::error file=' + annotation.file + ',line=' + annotation.line +
      ',title=Breaking contract change::' + escape(annotation.message));
  }
  if (report.failed) {
    console.log(report.errors.length ? 'Comparison incomplete.' :
      report.hasPrBreaking && report.strict ? 'Strict PR compatibility failed.' : 'Changeset coverage failed.');
    process.exitCode = report.errors.length ? incompleteExit : 1;
  }
}
