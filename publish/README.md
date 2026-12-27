# Publish approved contracts to GitHub Packages

This opt-in Linux action publishes stable npm packages after a maintainer merges a [Version Contracts proposal](../proposal/README.md). Each invocation checks the approved contents and reads the exact packages back from the registry. It creates no Git tag, GitHub Release or consumer update.

## Prepare a trusted job

1. Configure the producer’s release branch to match the repository default branch, set `release.tag` to `false` for a tagless release and add an npm manifest under each contract you want to publish. Use a scoped name under the repository owner and set `repository` to the producer’s GitHub URL. Omit `publishConfig`. Review the package files and visibility before authorizing publication.
2. Pin the action and matching native CLI source to reviewed commits. Build the CLI outside the producer tree in a separate read-only job. Carry its digest and binary to the publishing job. Do not run producer code or install its dependencies in the token-bearing job.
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
| `group-tag` | Existing lightweight group tag for an approval with `release.tag: true`. Leave empty for tagless approvals. |
| `verify-only` | Set to `true` with a pinned approval and a token limited to `contents: read`, `pull-requests: read` and `packages: read`. Omit `initial-package`. |

## Select a tagged approval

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
