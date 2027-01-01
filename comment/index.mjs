import assert from 'node:assert/strict';
import { adapterDigest, run } from '../review/context.mjs';
import { postComment, readReport } from '../review/feedback.mjs';

await run('comment', context => {
  const evidence = readReport(context);
  assert.equal(evidence.report.build.adapterDigest, adapterDigest(), 'Different review adapters');
  return postComment(context, evidence);
});
