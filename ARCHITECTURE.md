# Contractual Actions for workspaces

**Decision accepted · Implementation pending**

Keep one repository and one Action release version. Give each operation its own
Action and provide three reusable workflows that compose them. A team can start
with a read-only pull request check and adopt versioning or publication later.

These are design names. [The published snapshot release](https://github.com/contractual-dev/action/releases/tag/v0.2.0-beta.2)
contains the root Action and Setup. The [current workspace preview](README.md#workspace-lifecycle-on-this-branch)
uses a different set of paths. Check the selected release before using any path.

## What a team runs

| Reusable workflow | Trigger in the caller | Jobs and outcome |
| --- | --- | --- |
| `contract-check.yml` | Pull request | Check the proposed change. Optionally update the PR comment. Require the check even when comments are disabled. |
| `version-contracts.yml` | Trusted default branch push or manual run | Plan versions. If there is work, open or update one Version Contracts PR and independently verify it. Stop for review. |
| `publish-contracts.yml` | Approved merge, existing approval tag or explicit recovery run | Verify the approval and deliver packages. Optionally create a GitHub Release and notify source PRs. |

The caller controls triggers and grants permissions. Each workflow uses
`workflow_call`. Give each writer its own [job permissions](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idpermissions).
Running two Actions as steps in one job gives both access to that job's token.
Run Setup in each job that needs the CLI. Use the same verified CLI version
throughout a run. Never transfer a runner-local executable path between jobs.

## Nine Actions, one responsibility each

Paths are relative to `contractual-dev/action`. The last column lists the only
write permissions each job needs. All other access is read-only or absent.

| Path | Responsibility and observable result | Write permissions |
| --- | --- | --- |
| `/setup` | Install a verified CLI and expose its path, SHA-256 and signed source revision. | None |
| `/check` | Compare the PR and cumulative changes, check changeset coverage, emit the report and enforce policy. | None |
| `/comment` | Render the check report and update one bot-owned comment on the current PR. | Pull requests |
| `/plan` | Calculate proposed versions and changelogs from recorded intent. Report an empty plan without writing. | None |
| `/propose` | Recheck the trusted base and update the signed proposal branch and Version Contracts PR. | Contents and pull requests |
| `/verify` | Independently recompute the proposal and reject stale, edited or untrusted proposals. | None |
| `/publish` | Reconcile approved packages with the registry and emit receipts for verified versions. | Packages for uploads only |
| `/release` | Create or reconcile the GitHub Release and approved archive attachments for an existing tag. | Contents |
| `/notify` | Update eligible source PR comments with verified delivery results. | Pull requests |

## Rules that hold across jobs

**The check owns the verdict.** Suppose `POST /orders` starts allowing responses
without `items`. Adding a major changeset explains the change. A client that
reads `order.items.length` can still fail. A strict check fails on that break.
Report changeset coverage separately so a compatible edit missing required
intent fails coverage. An incomplete comparison must also fail the check.

Emit the summary, annotations and report before failing the check. Preserve
the report on failure so the optional comment job can explain it. Pass the
expected report digest through a job output and check it after download.
The comment job runs without checking out PR code. Skip it on forks and
keep the read-only verdict.
Reject reports from another revision, run or attempt. Serialize comment updates
per PR and recheck live refs before writing.

**Verification leaves approval to people.** A green proposal check cannot
authorize publication. Verify against the trusted base without executing
proposed code. A producer accepts the reviewed proposal through a
[regular merge commit](publish/README.md#review-and-recovery) preserving both
parents. If the producer requires a tag, its trusted workflow creates the
lightweight group tag at that approval. None of the nine Actions moves a tag.

**A retry uses the same approval.** Pass the approval SHA, release ID and report
digest separately from the transferred report. Verify the registry contents
again before creating downloads or notifications. If only Orders uploaded,
keep the failed delivery visible. Retry Payments without uploading Orders
again. Reject conflicting bytes. A replay must leave existing releases,
attachments and comments unchanged when their contents already match.

Release and notification are independent opt-ins. Grant each job package read
access only to the approved packages. Keep both disabled when repository
readers lack permission to see the package information. Never advertise a
download until the attachment has been verified.

## Implementation and rollout

Keep contract rules in the CLI. The Actions translate GitHub events, verify
evidence and perform authorized GitHub operations. Share internal helpers for
Git, approval identity, report validation and comment ownership. No Action
should import another Action's writer to reuse a helper. Keep evidence digests
covering the implementation when modules move.

1. Split `review` into `check` and `comment` first. Prove a strict failure still
   blocks a fork and a comment-free PR. Prove a later repair updates the same
   comment and an older run cannot overwrite it.
2. Split `proposal` into `plan`, `propose` and `verify`. Exercise an empty plan,
   a denied writer and a proposal that goes stale before review.
3. Keep `publish` separate. Split `finalize` into `release` and `notify`. Test
   interruption after upload, recovery, a second replay and restricted readers.
4. Run all three reusable workflows against real producer and consumer
   repositories. Verify the published CLI through Setup without an override.
   Test with separate job tokens and record the exact Action and CLI revisions.

Keep the root `mode` interface for snapshot projects during migration. Freeze
new features there and publish migration instructions before deprecation.
Version all nine paths and three workflows together because they exchange
the same reports and approvals. Keep the CLI independently versioned. A
numbered Action release and moving `@v0` are separate decisions.

Apply the same permission boundaries when releasing this repository. Run
installation, builds, tests and the default Setup check in a read-only job.
Only the protected release job may write a tag or publish the Action after
checking the approved commit against the verified revision.
