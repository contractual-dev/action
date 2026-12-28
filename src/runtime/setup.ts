import * as core from '@actions/core';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { installNativeCli } from './installer.js';

/** Install a pinned native CLI for the remaining workflow steps. */
export async function runSetup(): Promise<void> {
  const version = core.getInput('version', { required: true });
  const token = core.getInput('github-token', { required: true });
  const { path: executable, coreSha } = await installNativeCli(version, token);
  // The lifecycle actions validate the installed executable, not the compressed archive.
  const cliSha256 = createHash('sha256').update(readFileSync(executable)).digest('hex');
  core.addPath(dirname(executable));
  core.setOutput('version', version);
  core.setOutput('path', executable);
  core.setOutput('core-sha', coreSha);
  core.setOutput('cli-sha256', cliSha256);
  core.info(`Installed Contractual ${version}.`);
}
