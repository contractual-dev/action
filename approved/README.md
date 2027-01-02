# Write approved contract bytes

This read-only Action runs the native CLI's contract approved command with a
contract name and full approval commit SHA. It writes the CLI's exact stdout
bytes to a new private file under runner.temp and returns path and sha256.
A failed lookup produces no file output. The Action does not parse, normalize
or reserialize the contract.

Use Setup's path and cli-sha256 outputs from the same job. Check out the
producer repository with fetch-depth: 0 and an origin remote. The native CLI
verifies that the requested approval belongs to that origin. Pass a full
40-character commit SHA to the commit input.

The approved path and command are unreleased. Use this Action when the selected
major-version Action tag contains this path and Setup installs a CLI release
with the command. The current Setup default predates it.

The returned file is suitable for a Platform E2E or SDK step. Pass path via
the step output to that step, and use sha256 when transporting the file between
jobs.
