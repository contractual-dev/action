# Publish approved contracts to GitHub Packages

> **Preview.** Action `v0.2.0-beta.2` does not include `publish/action.yml`.
> Wait for a [workspace release](../README.md#workspace-lifecycle-on-this-branch)
> with this subaction and use its exact tag with a compatible native CLI.
> [Setup](../setup/README.md) can supply the executable, its digest and
> source commit in the same job as an alternative to a separate build.

This opt-in Linux action publishes stable npm packages after a maintainer merges a [Version Contracts proposal](../proposal/README.md). Each invocation checks the approved contents and reads the exact packages back from the registry. It creates no Git tag, GitHub Release or consumer update.

## Prepare a trusted job

1. Configure the producer’s release branch to match the repository default branch, set `release.tag` to `false` for a tagless release and add an npm manifest under each contract you want to publish. Use a scoped name under the repository owner and set `repository` to the producer’s GitHub URL. Omit `publishConfig`. Review the package files and visibility before authorizing publication.
2. Build the matching native CLI from a trusted release outside the producer tree in a separate read-only job. Carry its digest and binary to the publishing job. Do not run producer code or install its dependencies in the token-bearing job.
3. Trigger on default-branch pushes. Restrict the job to the trusted repository and branch. Set `contents: read`, `pull-requests: read` and `packages: write`. Serialize publishers per repository, retain queued work and keep credentials out of the checkout.
4. Check out the exact push SHA with full Git history and `persist-credentials: false`. Call the `publish/` subaction with the inputs below.

| Input | Expected value |
| --- | --- |
| `cli` | Absolute path to the trusted binary under `runner.temp` and outside the working tree |
| `cli-sha256` | SHA-256 from the trusted build |
| `core-sha` | Full source commit of that build |
| `github-token` | The publishing job’s `github.token` |
| `initial-package` | Optional exact first-publication grant, such as `@acme/payments-api@3.0.0`. Omit the grant on subsequent versions. |
| `approval-sha` | Full merge commit for a manual retry or read-only verification. Check out that same commit. |
| `release-id` | Pair this ID with the exact `approval-sha` for a manual write retry. Read-only verification only requires the approved SHA. |
| `all-pending` | Explicit manual recovery only. Requires matching workflow dispatch consent. |
| `group-tag` | Existing lightweight group tag for an approval with `release.tag: true`. Leave empty for tagless approvals. |
| `verify-only` | Set to `true` with a pinned approval and a token limited to `contents: read`, `pull-requests: read` and `packages: read`. Omit `initial-package`. |

## Select a tagged approval

For `release.tag: true`, create a lightweight tag at the full approval SHA
in a separate trusted job after verifying the merged Version Contracts PR.
The tag must be the release ID. An annotated tag points to a tag object and
fails the publisher’s exact ref check. Never move an existing tag.

If the job uses [`GITHUB_TOKEN`](https://docs.github.com/en/actions/concepts/security/github_token#when-github_token-triggers-workflow-runs),
the tag push will not start another workflow. Run Publish as a dependent job
on that same default-branch push, check out the approved merge with all tags
and pass the verified tag name as `group-tag`. For a later retry, use the
targeted manual dispatch below.

To use a tag trigger, protect the tag namespace, pin the workflow to trusted
code and pass the exact tag name to `group-tag`. The push must create the
canonical release tag at the approved merge. Fetch all history and tags. The
Action checks the live GitHub ref, the native CLI verifies the local ref and
both check the full approval SHA. Retrying a tagged approval via dispatch
requires `group-tag`, `release-id` and `approval-sha`. Never derive a tag
from an unrelated PR or untrusted workflow input. This adapter never writes a
ref. See [Finalize](../finalize/README.md) for optional post-publication steps.

## Review and recovery

Use a regular merge commit with the current default branch as first parent and the signed proposal tip as second parent. Preserve the bot’s PR title and description. Squash, rebase, manual edits, merge conflict fixes and stale proposals require a fresh review. An unrelated push that leaves the release record untouched emits `status=skipped`.

The action checks the merged PR, signed commit, source associations and current default-branch history. The CLI reconstructs the approved package bytes. Keep `initial-package` scoped to one approved coordinate. A missing package may also indicate that the workflow token lacks access. Investigate permissions before changing a grant.

Success emits `status=verified`, `approval-sha`, `pr-number`, `release-id` and `receipts`. The receipts contain the exact package, version, reviewed digest, readback status and whether a write was attempted or acknowledged. Check the step summary and install the exact approved version with a separate read-only token to verify consumption.

After interrupted delivery, rerun the job. For a later workflow repair, dispatch on the trusted default branch with `approval-sha` pinned to the earlier merge and its matching `release-id`. The merge must remain in the live branch’s first-parent history. Each retry reconciles against the registry independently. Missing approval evidence, denied access, conflicting bytes or an unverified readback fail the job.

## Recover all pending approvals

Use a dedicated manual workflow restricted to the trusted default branch.
Declare the following dispatch input and pass
`all-pending: ${{ inputs.all-pending }}` to the pinned Publish action. Require
the job condition `if: inputs.all-pending && github.ref_name == github.event.repository.default_branch`.
Use the same token permissions, serialization and trusted CLI setup as the
registry job. Check out the dispatch commit with all history and tags and
disable persisted credentials.

```yaml
on:
  workflow_dispatch:
    inputs:
      all-pending:
        description: Recheck all approvals and publish missing versions of known packages
        type: boolean
        default: false
        required: true
```

Both the event and Action input must explicitly select recovery. Omit
`release-id`, `approval-sha`, `initial-package`, `group-tag` and `verify-only`.
A push cannot trigger this mode. Creating the first version of a package still
requires a separate targeted approval and grant.

Recovery walks release record changes in first-parent order. It uses temporary
detached Git worktrees without checking out producer files. For each npm
approval it rechecks the signed merge and source associations, verifies any
group tag, then runs the native CLI in read-only mode. Already verified
deliveries and Git-only records need no registry write. Only a confirmed
pending version can trigger a second approval check and normal per-package
reconciliation. A denied read or missing evidence alone cannot trigger a write.

Collect `recovery-report-path` with an artifact step using `if: always()`
when the path exists. The JSON identifies each approval and outcome.
`recovery-report-sha256` covers the exact file. One blocked or incomplete
group fails the job after independent groups have been checked.
`published-packages` lists only acknowledged, verified uploads. This mode
does not create GitHub releases, upload attachments or update comments.
For those effects, run a targeted retry and pass its single-approval evidence
to the separate Finalize job.

## Verify after a workflow repair

From a later trusted default-branch push, set `verify-only: 'true'` and pin `approval-sha` to the original merged commit. Check out that approval with full history. The workflow tip must still be the live default branch head, and its release record must match the approved record with no intervening release record changes. The native CLI must support the read-only protocol. A missing package, invalid archive, or any upload attempt fails verification.

## Collect evidence after success or failure

The JSON file at `report-path` identifies the repository, run, attempt, source
revision, release and reviewed members. Its `report-version` is `1`. Each member
includes the approved digest and its own outcome. Collect it with an artifact
step that runs even after a failed publish when the report path is set.

| Output | Meaning |
| --- | --- |
| `report-sha256` | Digest of the exact JSON file for a separate trusted job output |
| `source-sha` | Full approval SHA checked by this job |
| `publish-status` | `complete`, `partial` or `failed` for a validated delivery report |
| `published` | At least one new upload was acknowledged and verified in this attempt |
| `published-packages` | JSON array of newly uploaded and verified name/version pairs |

An existing verified version contributes to completion. A replay can therefore
return `complete`, `false` and `[]` together. A partial report keeps confirmed
members visible while failing the step. Missing, contradictory or mismatched
evidence fails closed. A later job must establish approval and package identity
again before acting on any package.
