import { redact, reportPath, reportVersion } from '../report.js';
import { projectPublication } from './publication-policy.js';
import type { PublicationEvidence } from './publication-types.js';

export { selectApprovals } from './publication-policy.js';
export { packageAccess, routeCredentials } from './publication-access.js';
export { finalizePublication } from './publication-finalization.js';

export function publicationResult(input: PublicationEvidence, secrets: string[] = []) {
  return projectPublication(input, reportPath('publish'), reportVersion, value => redact({}, value, secrets));
}
