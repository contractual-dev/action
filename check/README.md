# Check contracts on a pull request

> **Unreleased.** This example needs a release of `contractual-dev/action@v0`
> containing both `check` and `comment` and a workspace-compatible default
> [Setup](../setup/README.md). The current published snapshot release lacks
> these paths. Do not enable this workflow until the selected tag provides them.

Require **Contractual check** in branch protection. It runs on forks too. For a
read-only workflow, omit the job outputs, artifact upload and entire comment
job. The check still enforces policy and writes a summary and annotations.

```yaml
name: Contracts
on: pull_request
permissions: {}

jobs:
  check:
    name: Contractual check
    runs-on: ubuntu-latest
    permissions:
      contents: read
    outputs:
      digest: ${{ steps.review.outputs.report-sha256 }}
      core: ${{ steps.setup.outputs.core-sha }}
      url: ${{ steps.archive.outputs.artifact-url }}
    steps:
      - uses: contractual-dev/action/setup@v0
        id: setup
      - uses: actions/checkout@v6
        with:
          ref: ${{ github.sha }}
          fetch-depth: 0
          persist-credentials: false
      - name: Keep the proposed merge available and check out its PR head
        env:
          BASE_SHA: ${{ github.event.pull_request.base.sha }}
          HEAD_SHA: ${{ github.event.pull_request.head.sha }}
        run: |
          test "$(git show -s --format=%P "$GITHUB_SHA")" = "$BASE_SHA $HEAD_SHA"
          git -c core.hooksPath=/dev/null switch --detach "$HEAD_SHA"
      - uses: contractual-dev/action/check@v0
        id: review
        with:
          cli: ${{ steps.setup.outputs.path }}
          cli-sha256: ${{ steps.setup.outputs.cli-sha256 }}
          core-sha: ${{ steps.setup.outputs.core-sha }}
      - uses: actions/upload-artifact@v7
        id: archive
        if: >-
          !cancelled() && steps.review.outputs.report-path != '' &&
          github.event.pull_request.head.repo.full_name == github.repository
        with:
          name: contract-review-${{ github.run_attempt }}
          path: ${{ steps.review.outputs.report-path }}
          if-no-files-found: error

  comment:
    needs: check
    if: >-
      !cancelled() && needs.check.outputs.url != '' &&
      github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    concurrency:
      group: contractual-review-writer-${{ github.event.pull_request.number }}
      queue: max
    steps:
      - uses: actions/download-artifact@v8
        with:
          name: contract-review-${{ github.run_attempt }}
          path: ${{ runner.temp }}/evidence
      - uses: contractual-dev/action/comment@v0
        with:
          report: ${{ runner.temp }}/evidence/report.json
          report-sha256: ${{ needs.check.outputs.digest }}
          artifact-url: ${{ needs.check.outputs.url }}
          core-sha: ${{ needs.check.outputs.core }}
          github-token: ${{ github.token }}
```

## Reading the result

Set `contract-name` to expose that contract's declared changeset request as
`declared-bump`. The value is `none`, `patch`, `minor`, `major`, or `initial`.
An incomplete comparison leaves the output unset. An unknown name fails the
check. The value comes from the verified CLI report; consumers need no
changeset parser.

The check compares the PR head against the merge base and the proposed merge
against each approved contract. `has-pr-breaking` and `has-breaking` describe
these comparisons respectively. An unavailable result is omitted.

| Exit | Meaning |
| --- | --- |
| 0 | Policy passed. With `fail-on-breaking: 'false'`, new breaks are advisory. |
| 1 | A strict PR break or inadequate changeset coverage blocked the check. |
| 2 | The comparison was incomplete or the inputs or execution failed. |

A major changeset can satisfy coverage while the strict check still fails.
The check does not lint or create changesets. If a comparison report is
available, `report-path` and `report-sha256` are set before returning the
verdict. The upload and [comment](../comment/README.md) can therefore run
after failure. Never use `continue-on-error` to enable feedback.
