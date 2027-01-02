# Version Contracts candidate

> **Preview.** Action `v0.2.0-beta.2` does not include `proposal/action.yml`.
> Wait for a [workspace release](../README.md#workspace-lifecycle-on-this-branch)
> with this subaction and use its exact tag with a compatible native CLI.
> [Setup](../setup/README.md) can supply the executable, its digest and
> source commit in the same job as an alternative to a separate build.

Use this experimental subaction with a pinned native CLI that implements `action proposal`. It prepares an unpublished change for review. It cannot approve, merge, tag, publish or create a release.

## Separate Actions for new workflows

These paths are unreleased. Use the same compatible Action version in all
three jobs once available. Only the middle job needs write permission.

1. [Plan](../plan/action.yml) reports `pending` as `true` when there are
   edits. An empty plan is a successful no-op. Do not gate the next job on
   `changed`, which describes writes.
2. [Propose](../propose/action.yml) recomputes the plan on the same trusted
   revision. It creates or updates the PR, or returns the existing matching
   PR on retry. Pass `pr-number` and `proposal-sha` to the read-only verifier.
3. [Verify](../verify/action.yml) checks the proposal against the base. Run
   it whenever a proposal is returned, including when `changed` is false.
   Failure requires a fresh proposal or review. Success grants no approval.

The paths select fixed operations and accept no `phase` input. Workflows
using the existing `proposal` path still select a phase as described below.

## Workflow setup

Run the Action on Linux. Build the CLI from a trusted release outside the working tree. Check out the producer repository with `fetch-depth: 0` and `persist-credentials: false`. Supply `cli` as an absolute executable path under `runner.temp`, `cli-sha256` as its trusted SHA-256 digest, `core-sha` as the source commit and `github-token` as the job's `github.token`.

| Phase | Event and checkout | Job permissions |
| --- | --- | --- |
| `plan` | Push or manual dispatch on the default branch. Check out `github.sha`. No writes. | Contents read, pull requests read |
| `propose` (default) | Same events and checkout. Serialize writers per repository with `cancel-in-progress: false`. | Contents write, pull requests write |
| `verify` | Same-repository `pull_request` from `contractual/version-contracts` into the default branch. Check out `github.event.pull_request.base.sha`. | Contents read, pull requests read |

For an independent read-only check, follow the writer with a separate job on the same default-branch push or manual dispatch. Check out `github.sha` with full history and call `verify` with the writer’s `pr-number` and `proposal-sha` outputs. Skip that job when the plan is empty. Verification checks the standing proposal, never approves a pending workflow run, and fails if either branch moved.

Start with `plan`. Enable `propose` only on the trusted branch. Keep ordinary PR feedback separate from the proposal verifier. Never execute proposed code with the writer token.

The writer requires [permission to create pull requests](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#preventing-github-actions-from-creating-or-approving-pull-requests). GitHub can hold checks on a [workflow-created PR](https://docs.github.com/en/actions/concepts/security/github_token) for approval. A maintainer with write access can authorize those workflows from the PR after reviewing the changes. Approving a workflow does not approve the proposal.

## Verification and recovery

Each phase recomputes the plan from the exact base and verified GitHub associations. The Action constructs the expected tree with a temporary Git index. The writer checks the tree returned by GitHub, preserves its prior branch tip as a parent and refreshes one bot-owned PR without force. The verifier compares the recomputed tree and description with the signed proposal and checks live refs.

Only GitHub Actions bot commits and PRs are supported. Preserve the generated branch and description. For human edits, inspect the discrepancy and reconcile it before retrying. If GitHub denies PR creation after the branch is ready, correct permissions and rerun on the current base. A merge awaiting indexing also requires a retry. Identical input produces no further writes.

Inspect `pr-number`, `pr-url`, `proposal-sha`, `branch` and `changed` in the job outputs. A dry run or empty plan has no proposal number. The candidate does not implement registry delivery or approval processing.

## Inspect the proposal evidence

Each successful phase emits `source-sha`, `report-version` and `report-path`.
The version 1 report records the base commit, run and attempt, planned versions,
expected Git tree and any generated PR. `version-pr-url` and `pr-url` refer to
the same proposal. A proposal does not assign the release ID or authorize uploads.
