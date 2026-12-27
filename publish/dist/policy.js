'use strict';

require('util');

var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
function validSha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value) && value !== "0".repeat(40);
}
__name(validSha, "validSha");

// src/modes/publication-types.ts
function validIdentity({ releaseId, approvalSha }) {
  return validSha(approvalSha) && typeof releaseId === "string" && releaseId.length <= 248 && releaseId.startsWith(approvalSha.slice(0, 7) + "-") && /^[0-9a-f]{7}-[a-z]+-[a-z]+-[a-z]+$/.test(releaseId);
}
__name(validIdentity, "validIdentity");
function validRun(run) {
  return validIdentity(run) && run.mode === "publish" && run.sourceSha === run.approvalSha && /^[\w.-]+\/[\w.-]+$/.test(run.repository) && Number.isSafeInteger(run.runId) && run.runId > 0 && Number.isSafeInteger(run.attempt) && run.attempt > 0;
}
__name(validRun, "validRun");

// src/modes/publication-policy.ts
function candidates(event, approvals) {
  const { trigger, tag, releaseId, approvalSha, allPending } = event;
  if (trigger === "tag") {
    if (!tag || releaseId !== void 0 || approvalSha !== void 0 || allPending) return [];
    const matches2 = approvals.filter((item) => item.releaseId === tag);
    return matches2.length === 1 && matches2[0].tag === true ? matches2 : [];
  }
  if (tag !== void 0 || trigger !== "manual" && trigger !== "automatic") return [];
  if (allPending === true && trigger === "manual" && releaseId === void 0 && approvalSha === void 0) {
    return approvals.filter((item) => item.complete === false);
  }
  if (allPending || !releaseId || !approvalSha) return [];
  const matches = approvals.filter((item) => item.releaseId === releaseId && item.approvalSha === approvalSha);
  return matches.length === 1 ? matches : [];
}
__name(candidates, "candidates");
async function selectApprovals(event, git) {
  const selected = [];
  const outcomes = [];
  if (git.trusted !== true || !git.branch.trim()) return { selected, outcomes };
  const pending = candidates(event, git.approvals);
  const occurrences = /* @__PURE__ */ new Map();
  for (const { approvalSha } of git.approvals) {
    occurrences.set(approvalSha, (occurrences.get(approvalSha) ?? 0) + 1);
  }
  for (const approval of pending) {
    const { approvalSha, releaseId } = approval;
    const verified = validIdentity(approval) && occurrences.get(approvalSha) === 1 && await git.verify(approval) === true;
    outcomes.push({ releaseId, approvalSha, verified });
    if (verified) selected.push({ releaseId, approvalSha });
  }
  return { selected, outcomes };
}
__name(selectApprovals, "selectApprovals");
function projectPublication(input, path, reportVersion, clean) {
  const { repository, runId, attempt, mode, sourceSha, releaseId, approvalSha, deliveries } = input;
  if (!validRun(input) || !Array.isArray(deliveries) || !deliveries.length) {
    throw new Error("Publication evidence must identify one approval and workflow attempt.");
  }
  const names = /* @__PURE__ */ new Set();
  const rows = deliveries.map(({ name, version, newlyUploaded, verified: verified2, error }) => {
    if (!name || !version || names.has(name)) throw new Error("Missing or duplicate package identity.");
    names.add(name);
    return { name, version, newlyUploaded, verified: verified2, error };
  });
  const verified = rows.filter((row) => row.verified === true && !row.error);
  const uploaded = verified.filter((row) => row.newlyUploaded === true).map(({ name, version }) => ({ name, version }));
  const githubOk = input.requiredGitHubOperationsSucceeded === true;
  const failed = !githubOk || verified.length !== rows.length;
  const status = failed ? verified.length ? "partial" : "failed" : "complete";
  const outputs = {
    "source-sha": sourceSha,
    "report-version": reportVersion,
    "report-path": path,
    "publish-status": status,
    published: String(uploaded.length > 0),
    "published-packages": JSON.stringify(uploaded)
  };
  const report = {
    version: reportVersion,
    repository,
    runId,
    attempt,
    mode,
    sourceSha,
    releaseId,
    approvalSha,
    status,
    deliveries: rows,
    requiredGitHubOperationsSucceeded: githubOk,
    links: input.links,
    downloads: input.downloads?.map(({ name, version, available }) => ({ name, version, available })),
    feedback: input.feedback?.map(({ number, error }) => ({ number, error }))
  };
  const reports = {
    [path]: JSON.stringify(report, (_, value) => typeof value === "string" ? clean(value) : value, 2) + "\n"
  };
  const summary = clean([
    `## Publication ${releaseId} (${status})`,
    ...rows.map((row) => {
      const name = row.name.split("/").at(-1);
      const label = name.charAt(0).toUpperCase() + name.slice(1);
      const result = verified.includes(row) ? row.newlyUploaded ? "uploaded and verified" : "already verified" : "unresolved";
      return `- ${label} (${row.name}@${row.version}) \u2014 ${result}`;
    }),
    ...githubOk ? [] : ["Required GitHub operations did not complete."]
  ].join("\n"));
  return { outputs, reports, summary, failed };
}
__name(projectPublication, "projectPublication");

exports.projectPublication = projectPublication;
exports.selectApprovals = selectApprovals;
