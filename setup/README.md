# Setup Contractual

Install the native Contractual CLI in a GitHub Actions job to run individual
commands such as `contractual lint` and `contractual diff`.

By default, setup installs the exact CLI version tested with that Action
release. A new CLI release alone does not change the default. A later update
to the `v0` Action tag can change it.

Action `v0.2.0-beta.1` requires an explicit CLI version. You can omit
`version` once `v0` points to a release that includes this default.

```yaml
steps:
  - uses: actions/checkout@v4
  - uses: contractual-dev/action/setup@v0
  - run: contractual lint
  - run: contractual diff
```

To keep the same CLI when the Action updates, specify an exact version.

```yaml
- uses: contractual-dev/action/setup@v0
  with:
    version: '0.2.0-beta.0'
```

| Input | Required | Default | Description |
|---|---|---|---|
| `version` | No | `0.2.0-beta.0` | Exact published native CLI version, without the leading `v` |
| `github-token` | No | `${{ github.token }}` | Token used to verify the official release and artifact provenance |

The setup Action uses the same verified installer as the governance Action,
including platform selection, a signed release tag, SHA-256 and build provenance.
It adds the executable directory to PATH for subsequent steps in the job.

The outputs `version` and `path` report the installed version and absolute
executable path. This branch also exposes two outputs for the upcoming
lifecycle actions. `core-sha` identifies the signed tag's source commit
verified by the build attestation. `cli-sha256` is the digest of the installed
executable. Pass `path`, `cli-sha256` and `core-sha` from the same setup step in the same job.

For a setup step with `id: setup`, the following input mapping passes the
verified binary to a lifecycle action. These outputs and actions are not
available in Action `v0.2.0-beta.2`. The current default CLI
`0.2.0-beta.0` also predates the workspace commands.

```yaml
with:
  cli: ${{ steps.setup.outputs.path }}
  cli-sha256: ${{ steps.setup.outputs.cli-sha256 }}
  core-sha: ${{ steps.setup.outputs.core-sha }}
```

GitHub-hosted Linux, macOS and Windows runners provide the
required Node 24 runtime, GitHub CLI with attestation support and `tar`.

See [Contractual releases](https://github.com/contractual-dev/contractual/releases)
for available native CLI versions.
