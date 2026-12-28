# Setup Contractual

Install a verified native CLI and add it to PATH for the rest of the current job.

## Choose a version

| Action | CLI when `version` is omitted | Commands |
| --- | --- | --- |
| [Published v0.2.0-beta.2](https://github.com/contractual-dev/action/releases/tag/v0.2.0-beta.2) | `0.2.0-beta.0` | Snapshot projects |
| Next beta candidate on this branch | `0.3.0-beta.0` (proposed) | Workspace projects after the matching CLI is published |

The candidate requires a signed [native CLI release](https://github.com/contractual-dev/contractual/releases).
Until that release is available, installing the candidate default will fail. Setup never
switches to another version if a release is missing or verification fails.

For an existing snapshot project, pin both the Action and CLI.

```yaml
steps:
  - uses: actions/checkout@v4
  - uses: contractual-dev/action/setup@v0.2.0-beta.2
    with:
      version: '0.2.0-beta.0'
  - run: contractual lint
  - run: contractual diff
```

The Action and CLI have independent versions. Publishing a CLI does not change
an existing Action tag. The moving `v0` alias can pick up a new default when
maintainers advance it. Action `v0.2.0-beta.1` requires an explicit version.

## Inputs and installation

| Input | Required | Description |
| --- | --- | --- |
| `version` | No | Exact published native CLI version without the leading `v`. See the defaults above. |
| `github-token` | No | Token for verifying the official tag and build provenance. Defaults to `${{ github.token }}`. |

Setup selects the platform archive, verifies its SHA-256, signed tag and
build provenance, and checks the extracted executable's version. GitHub-hosted
Linux, macOS and Windows runners provide Node 24, the GitHub CLI with
attestation support and `tar`.

## Workspace preview

Use the [workspace lifecycle](../README.md#workspace-lifecycle-on-this-branch)
with a matching published pair. The published Action `v0.2.0-beta.2` lacks the
four workspace subactions and the two provenance outputs. Do not run the old
snapshot initialization in a new workspace.

After installing the workspace CLI, check it against your own repository.

```sh
contractual --version
contractual project init --dry-run --format json
```

The preview lists detected documents without creating workspace files.
In an initialized workspace, run `contractual project status` and
`contractual contract diff <name>` to compare a contract with its approval.

| Output | Meaning |
| --- | --- |
| `version` | Installed CLI version |
| `path` | Absolute executable path |
| `cli-sha256` | SHA-256 of the executable after extraction |
| `core-sha` | Commit from the signed CLI tag, verified against the build attestation |

Run Setup in every job that uses the CLI. With `id: setup`, pass the following
inputs from the same step to the workspace subaction in that job.

```yaml
with:
  cli: ${{ steps.setup.outputs.path }}
  cli-sha256: ${{ steps.setup.outputs.cli-sha256 }}
  core-sha: ${{ steps.setup.outputs.core-sha }}
```
