# Comment on a contract check

> **Unreleased.** See the [complete two-job example](../check/README.md) for
> release prerequisites and permissions.

Use this optional writer on same-repository pull requests. It updates one
bot-owned comment and returns its `comment-id`. A successful write means the
feedback was delivered. Require the separate **Contractual check** job for
the verdict. A failed check can have a successful comment.

Download only this attempt's artifact into `runner.temp`. Pass the report
digest and CLI source revision directly from the check job. The writer checks
the digest, adapter, revision, workflow, run and attempt before contacting
GitHub. It skips forks. Give it no checkout, CLI or package credentials.

Serialize writers per PR, including any [legacy feedback jobs](../review/README.md).
Use one workflow path and do not cancel a writer in progress. Rerun the check
and its dependent writer together so their attempt numbers match.

When replacing `review`, replace `phase: analyze` with `check` and
`phase: feedback` with `comment`. Move the required status check to the
read-only job and retain the writer lock. Remove the fork feedback job only
after the new required check runs on forks.
