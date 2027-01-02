# Optional GitHub finalization

> **Preview.** Action `v0.2.0-beta.2` does not include `finalize/action.yml`.
> Wait for a [workspace release](../README.md#workspace-lifecycle-on-this-branch)
> with this subaction and use its exact tag with a compatible native CLI.
> [Setup](../setup/README.md) can supply the executable, its digest and
> source commit in the same job as an alternative to a separate build.

Run `finalize/` as a separate Linux job after [Publish](../publish/README.md).
By default it skips all work. Decide explicitly which readers may receive
package metadata or archive contents. If the package audience is narrower than
the repository audience, keep finalization disabled. The workflow owner must
verify that policy before setting `same-audience`.

## Separate writers for new workflows

The new [Release](../release/action.yml) and [Notify](../notify/action.yml)
paths are unreleased. Each independently verifies the approval, report and
registry readback described below. A caller must confirm `same-audience` for
each job. Neither writer may publish a package.

| Path | Job permissions | Effect |
| --- | --- | --- |
| `release` | Contents write, pull requests read, packages read | Reconcile a release for an existing group tag. Set `attachments` explicitly to include verified archives. |
| `notify` | Contents read, pull requests write, packages read | Update eligible source PR comments with verified package results. No release or downloads are assumed. |

Run either or both jobs after Publish. Pass the same report and trusted
job outputs to each. Do not give a writer the other job's token. Check
`status` for `feedback-incomplete` when monitoring notifications. Retry
the failed effect without issuing a new version. The existing `finalize`
entrypoint retains the combined flags documented below.

## Prepare the two jobs

1. In the registry job, expose the publisher's `report-sha256`, `approval-sha`
   and `release-id` as job outputs. Copy the file at `report-path` to a known
   artifact name under `runner.temp`. Upload it even after partial delivery
   using `if: always() && steps.publish.outputs.report-path != ''`. Include
   the run ID and attempt in the artifact name. Keep package write access here.
2. Schedule the finalizer with `needs: [registry, build]` and
   `if: always() && !cancelled() && needs.registry.outputs.report-sha256 != ''`.
   Give it `packages: read`, `contents: read` and `pull-requests: read`.
   Upgrade contents to write only for releases, pull requests to write only
   for comments. Serialize runs per approval. Never execute producer code.
3. Check out the exact approved merge with `fetch-depth: 0`, all tags and
   `persist-credentials: false`. Download this attempt's JSON to
   `runner.temp/evidence/report.json`. Fetch the matching native CLI
   independently from the trusted build job. Use the same published Action
   tag as Publish. Scope the package read token to the approved packages.
4. For a GitHub Release, the approval must enable both `release.tag: true`
   and `release.github: true`. Protect the pre-existing lightweight tag from
   changes and deletion. It must equal the exact approved release ID. Supply
   that same ID as `group-tag` to both jobs. For tagless comment-only feedback,
   omit `group-tag`, `release` and `attachments`.

Example inputs for the finalization step when the repository owner has
authorized all three effects. This fragment starts at the step’s `with` key.

```yaml
with:
  cli: ${{ runner.temp }}/contractual
  cli-sha256: ${{ needs.build.outputs.digest }}
  core-sha: ${{ needs.build.outputs.core-sha }}
  github-token: ${{ github.token }}
  packages-token: ${{ secrets.CONTRACTUAL_PACKAGES_READ }}
  approval-sha: ${{ needs.registry.outputs.approval-sha }}
  release-id: ${{ needs.registry.outputs.release-id }}
  group-tag: ${{ needs.registry.outputs.release-id }}
  report: ${{ runner.temp }}/evidence/report.json
  report-sha256: ${{ needs.registry.outputs.report-sha256 }}
  same-audience: 'true'
  release: 'true'
  attachments: 'true'
  comments: 'true'
```

## Verification

The finalizer rechecks the signed proposal, merged source PRs, first-parent
history and current registry bytes. The SHA-256 from the registry job is
independent of the JSON artifact. The native CLI fetches archives afresh into
a private temporary directory. No archive artifact is accepted. Only packages
confirmed by both jobs may have their exact bytes attached, up to 128 MiB
total. A partial result leaves other members unresolved. Git-only members are
omitted. A failed registry job stays failed.

## Release title and notes

The existing tag identifies the approval. For one visible contract the
title is its exact contract ID and version, for example `orders-api@1.4.2`.
Groups and titles over 120 characters use the UTC date of the approval
commit and the Version Contracts PR number, for example
**Contracts · 2026-04-22 (#18)**. This stays stable across retries.
The merge subject and GitHub's generated notes play no part in the output.

Each section shows the approved version transition, highest requested
bump, schema type and changeset summaries in file path order. A shared
changeset appears under each contract it affects. Summaries are rendered
as text and link to their source PR only when the recorded merge SHA
matches. The footer links to the approved Version Contracts PR.

The exact `npm install` command appears only for verified packages.
Download links appear after GitHub confirms the matching archives. A retry
can therefore fix delivery status without rewriting the approved changes.

## Recovery

Re-run both jobs together on recovery. An older attempt's report is rejected.
The action declines Latest on creation and never replaces a conflicting asset.
On a mutable bot release it fills a missing title and refreshes only the
`contractual:downloads` block. It preserves nonempty titles, surrounding
notes and the existing Latest choice. It leaves immutable releases alone.
It verifies the asset digest and size before announcing a download. Inspect
ambiguous or incomplete assets before retrying. Keep the same feature inputs
across retries. GitHub operations use a fresh state check before a write.
Serialize writers because GitHub cannot atomically compare comment bodies
and submit an edit.

Only existing, accessible bot comments on verified source PRs are updated.
Missing comments are skipped. Failed feedback appears separately in
`feedback` with `status=feedback-incomplete`. Check `release-url` and
`attachments-verified` for the release outcome. Automated tests exercise
simulated GitHub responses, including lost responses and conflicts.
