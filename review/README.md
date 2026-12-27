# Pull request review writer

Use one feedback job per review. Give every job that can update the Contractual
comment in this repository the same per-PR concurrency group. Put the lock on
the feedback job so analysis can run in parallel.

```yaml
jobs:
  feedback:
    needs: analyze
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    concurrency:
      group: contractual-review-writer-${{ github.event.pull_request.number }}
      queue: max
    # Download this attempt's verified report before invoking the feedback action.
```

Remove workflow-level cancellation and do not set `cancel-in-progress: true` on
the writer. Stopping the runner during a write can release its slot while an API
request is still in flight. [Queueing multiple jobs](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#concurrency)
also avoids replacing a pending current review with a late rerun. Use one workflow
path per repository for reviews. A report from another path cannot supersede a
stamped comment. The writer needs a fresh analysis artifact on each attempt, so
rerun the analysis job and its dependents together.

The lock serializes the comment mutations. Within it, the action checks the
event, live PR, writer generation, unique comment owner and unchanged body.
It reads the actual base and head Git refs before and after publishing. This
requires read access to repository contents even with pull request write access.
It accepts an existing v1 comment without a generation during the first upgrade.
If the PR changes during a write, the action withholds annotations and replaces
its own exact obsolete result with a short superseded notice. The next current
review reuses that comment ID.

GitHub does not atomically compare PR refs when updating an issue comment.
A writer outside this group, forced cancellation or a network failure can
interrupt reconciliation. Rerun the current analysis to reconcile feedback.
