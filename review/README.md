# Pull request review writer

> **Preview.** Action `v0.2.0-beta.2` does not include `review/action.yml`.
> Wait for a [workspace release](../README.md#workspace-lifecycle-on-this-branch)
> with this subaction and use its exact tag with a compatible native CLI.
> [Setup](../setup/README.md) can supply the executable, its digest and
> source commit in the same job as an alternative to a separate build.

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

## Review declared consumers

When the native check supplies service declarations, a changed contract shows
the direct local consumers at both ends of each comparison. For example,
a PR that removes a Checkout declaration while adding the Storefront service
might show these lines.

> **Declared workspace consumers**
>
> - Merge base → PR head · `checkout` → `storefront`
> - Last approval → proposed merge · `checkout` → `logistics`, `storefront`

The second line can include a new declaration on the target branch. A missing
declaration does not prove that a service stopped calling the API. Check the
consumer implementation and its tests before deciding whether to roll out a
breaking change. Scoped package references, external repositories and runtime
usage are outside this comparison.

In the review artifact, read `contracts[].declaredImpact.pr` and
`contracts[].declaredImpact.cumulative` for the changed scopes. Each side
(`before` and `after`) lists `providers` and `consumers`. The comment shows up
to five consumer names per side. Unsafe or long service labels are withheld
from both the comment and artifact, with `omittedConsumers` or
`omittedProviders` counts in the artifact. Earlier CLIs omit this evidence.
Declarations do not change the compatibility or version coverage verdict.

## Read the check

Use the same `fail-on-breaking` input in both phases. The default is `true`.
Setting it to `false` leaves the PR verdict visible and keeps the required
cumulative changeset bump in force. Review never writes a changeset.
`changeset-created` is always `false`.

Both phases expose `source-sha` and `report-version`. Read `has-changes`,
`has-pr-breaking` and `has-breaking` for the PR changes, PR verdict and
cumulative verdict. An unavailable verdict is unset and blocks the check.
On an unrelated PR the writer leaves the conversation quiet. It refreshes a
previously posted comment if a revert removes the last contract change.

## Guided review comments

The job summary and the existing bot comment share one renderer. A caution
highlights a breaking change in this PR. A warning can distinguish earlier
changes since approval or advisory compatibility. Incomplete comparisons
show the recovery step. A summary table separates PR compatibility, the
cumulative minimum bump and changeset coverage. Expand the details for
individual findings, declarations and source links.

With a compatible CLI, a removed response requirement can include structured
evidence. For example, the following change can be demonstrated with a
generated JSON body.

> [!CAUTION]
> **`POST /orders` can now return `201` without `items`.**
>
> Restore `items` in the required response fields for `application/json`.

**Example response** · `{"id":"example"}`

Rejected by the previous schema · Accepted by the proposed schema

Only the CLI compares the two schemas. The adapter checks the operation,
response, media type and removed field against that comparison and restricts
the sample to the generator's fixed values. Older reports and unsupported
evidence get structural wording. The example illustrates a contract change.
It establishes neither an observed server response nor a consumer failure.
