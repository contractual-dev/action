# Reusable Contractual workflows

**Unreleased.** The files below call the workspace Actions through `@v0`.
The published snapshot tag does not have those entrypoints. They require
the new Actions, a matching verified Setup default and a separately approved
major alias update. A numbered release alone will not activate these calls.
Do not install the examples before that promotion. Pinning a workflow alone
does not pin the Action references inside it.

## Start with a pull request check

The caller chooses the trigger. Give each caller job only the permissions its
selected workflow needs. Keep the read-only check required in branch protection.

```yaml
name: Contract review
on: pull_request
permissions: {}
jobs:
  review:
    permissions:
      contents: read
      pull-requests: write
    uses: contractual-dev/action/.github/workflows/contract-check.yml@v0
    with:
      comment: true
```

[Contract check](.github/workflows/contract-check.yml) evaluates PR and cumulative
changes separately. Strict mode defaults to on. Set `fail-on-breaking: false`
to make new breaks advisory while retaining changeset coverage. Commenting
defaults to off. Forks run the check without uploading a report or writing
comments. Same-repository writers can report a failure without turning it
into a pass. Rerun both jobs together so the report belongs to this attempt.

## Prepare versions

Call [Version Contracts](.github/workflows/version-contracts.yml) on a push to
the default branch or a manual dispatch there. Grant contents and pull requests
write access to the caller. Only Propose receives those grants. Plan and Verify
use read access. The workflow returns `pr-url` when there is work. A verified
proposal still requires maintainer review and a regular merge commit preserving
both parents. See [proposal prerequisites](proposal/README.md).

## Deliver an approved release

Call [Publish contracts](.github/workflows/publish-contracts.yml) only from a
trusted producer workflow. Grant contents and pull requests read access and
packages write access. Enable release or notification jobs only when the
repository audience may receive the package information.

| Trigger | Selection |
| --- | --- |
| Default branch push | Publish the merged approval. Unrelated pushes skip delivery. |
| Group tag creation | Supply the existing `group-tag` matching the protected lightweight tag. |
| Manual dispatch from the default branch | Supply the original full `approval-sha`, `release-id` and, for tagged releases, `group-tag`. |

Only the registry job gets package write access. For first publication,
`initial-package` grants permission for one exact scoped name and version.
See [registry policy](publish/README.md) for setup and recovery.

- `release: true` needs contents write, an existing approved group tag and
  `same-audience: true`. Set `attachments: true` to include verified archives.
- `notify: true` needs pull requests write and `same-audience: true`. A failed
  notification is visible separately from the registry outcome.
- Both optional jobs use packages read access. Each rechecks the approval and
  registry receipts. Neither job runs producer code. A partial delivery keeps
  the registry job red while allowing feedback about verified members.

The workflow output `status` describes the registry outcome. For a retry, use
the same approval. Verify each job separately before claiming complete delivery.
The workflow creates no tag and grants no package access to consumers.
