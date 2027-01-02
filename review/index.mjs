import assert from 'node:assert/strict';
import { analyze } from './analyze.mjs';
import { input, outputs, run, strictPolicy, temporary } from './context.mjs';
import { postComment, readReport } from './feedback.mjs';
import { render } from './report.mjs';
import { enforce } from './verdict.mjs';

// Compatibility for workflows that enforce policy only in the feedback job.
const phase = input('phase');
await run(phase === 'analyze' ? 'analyze' : 'feedback', async context => {
  if (phase === 'analyze') {
    analyze(context, temporary(input('report')));
    return;
  }
  assert.equal(phase, 'feedback');
  const evidence = readReport(context);
  const { report, artifact } = evidence;
  assert.equal(report.strict, strictPolicy());
  if (input('github-token')) await postComment(context, evidence);
  outputs(report);
  enforce(report, render(report, artifact), 1);
});
