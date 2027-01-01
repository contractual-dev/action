import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { analyze } from '../review/analyze.mjs';
import { env, run } from '../review/context.mjs';
import { enforce } from '../review/verdict.mjs';

await run('check', context => {
  const path = join(mkdtempSync(join(env.RUNNER_TEMP, 'contractual-')), 'report.json');
  enforce(analyze(context, path));
});
