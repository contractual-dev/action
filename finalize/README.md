# Optional GitHub finalization

Run `finalize/` as a separate Linux job after [Publish](../publish/README.md).
By default it skips all work. Decide explicitly which readers may receive
package metadata or archive contents. If the package audience is narrower than
the repository audience, keep finalization disabled. The workflow owner must
verify that policy before setting `same-audience`.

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
   independently from the trusted build job. Pin every action to a reviewed
   commit. Use a package read token scoped to the approved packages.
4. For a GitHub Release, the approval must enable both `release.tag: true`
   and `release.github: true`. Protect the pre-existing lightweight tag from
   changes and deletion. It must equal the exact approved release ID. Supply
   that same ID as `group-tag` to both jobs. For tagless comment-only feedback,
   omit `group-tag`, `release` and `attachments`.

Example step for a repository where all three effects have been authorized.
Replace the action placeholder with the full reviewed commit before use.

```yaml
- uses: contractual-dev/action/finalize@<reviewed-action-sha>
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

## Recovery

The finalizer rechecks the signed proposal, merged source PRs, first-parent
history and current registry bytes. The SHA-256 from the registry job is
independent of the JSON artifact. The native CLI fetches archives afresh into
a private temporary directory. No archive artifact is accepted. Only packages
confirmed by both jobs may have their exact bytes attached, up to 128 MiB
total. A partial result leaves other members unresolved. Git-only members are
omitted. A failed registry job stays failed.

Re-run both jobs together on recovery. An older attempt's report is rejected.
The action declines Latest, never replaces a conflicting asset and edits only
its marked notes on a mutable bot release. It leaves immutable releases alone.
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
