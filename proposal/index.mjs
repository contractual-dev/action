import { run } from './run.mjs';

// Preserve the phase selector for existing workflows.
await run(process.env.INPUT_PHASE || 'propose');
