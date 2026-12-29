# Action acceptance tests

Use Node 24 and pnpm 10.26.2 in the Action repository.

- Run `pnpm test:acceptance` for all scenarios. Filter by W number with `-t W3`. The `[control]` case checks the existing GitHub Release helper independently of Publish.
- Run `pnpm typecheck:acceptance` to check the test files. The main typecheck covers source separately.

`action.test.ts` exercises the real check and release modes and GitHub helpers. It supplies CLI results and replaces GitHub, Git, filesystem and runner effects with observations in memory. Vite imports the Action metadata at collection for the omitted input default. New CLI fields, report shapes and history requests are provisional bindings. No check establishes actual hosted permissions, event delivery, runner isolation or registry access.

`publish.test.ts` exercises the internal publication decisions in `src/modes/publish.ts`. The examples supply trusted branch history, approval checks, registry observations and archive verification in memory. They check the selected approvals, reports, permissions, exact attachment bytes and proposed GitHub operations, including on partial delivery. The [Publish](../../publish/README.md) and [Finalize](../../finalize/README.md) entrypoints run in separate jobs with a pinned native CLI. Tests outside this directory exercise the adapters with temporary Git histories, subprocesses and simulated GitHub responses. Live registry access and hosted permissions require independent evidence.


## Example counts

The W1–W8 suite covers 55 expanded examples in the three Action feature files.
Two additional tests cover the ownership of copied comment markers and the
existing Release helper. The CI matrix builds a pinned native CLI and supplies
`CONTRACTUAL_TEST_NATIVE_CLI` and `CONTRACTUAL_TEST_NATIVE_SHA256` to the
native candidate and revision suites. The latter checks diverged Git history,
a dirty checkout, stale revisions, and widening and repairing a response
used by two endpoints. To reproduce them locally with a trusted CLI build,
set both variables to its absolute path and independently recorded digest,
then run `pnpm test`. CI fails if either value is missing.
Run `pnpm build` after changing the shared publication policy to regenerate
`publish/dist/policy.js` and `publish/dist/finalization.js` before testing the entrypoints.

The eight [Guided review cases](https://github.com/contractual-dev/contractual/blob/next/acceptance/features/action-guided-review.feature)
are separate from W1–W8. Run `pnpm exec vitest run tests/guided-review.test.ts`
to exercise the projection, generated Markdown and in-memory comment updates,
including additional malformed-evidence checks.
