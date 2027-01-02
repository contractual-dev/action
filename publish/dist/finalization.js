'use strict';

require('util');

var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
function validSha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value) && value !== "0".repeat(40);
}
__name(validSha, "validSha");

// src/render/pr-evidence.ts
function literal(text) {
  return "`" + (text || "\u2014").replace(/\x60/g, "\u2032").replace(/[\r\n]+/g, " ") + "`";
}
__name(literal, "literal");

// src/render/contract-release.ts
function prose(value) {
  return value.replace(/[\x00-\x1f\x7f]+/g, " ").trim().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/@/g, "&#64;").replace(/([\\`*_~[\]|#])/g, "\\$1");
}
__name(prose, "prose");
function capitalize(word) {
  return word.charAt(0).toUpperCase() + word.slice(1);
}
__name(capitalize, "capitalize");
function displayName(contract) {
  return contract.split(/[-_.]+/).map((word) => word.toLowerCase() === "api" ? "API" : capitalize(word)).join(" ");
}
__name(displayName, "displayName");
function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
__name(compare, "compare");
function title(entries, date, number) {
  if (entries.length === 1) {
    const [{ contract, pkg }] = entries;
    const coordinate = contract + "@" + pkg.version;
    if (coordinate.length <= 120) return coordinate;
  }
  return "Contracts" + (date ? " \xB7 " + date : "") + (number ? " (#" + number + ")" : "");
}
__name(title, "title");
function section(entry, root) {
  const { pkg, contract, verified, download, sources } = entry;
  const changes = [...pkg.changesets ?? []].sort((a, b) => compare(a.path, b.path));
  const bump = ["major", "minor", "patch", "initial"].find((level) => changes.some((c) => c.bump === level));
  const kind = pkg.type === "openapi" ? "OpenAPI" : pkg.type === "json-schema" ? "JSON Schema" : void 0;
  const version = pkg.prior ? pkg.prior + " \u2192 " + pkg.version : pkg.version;
  const detail = [`**${version}**`, bump && capitalize(bump), kind].filter(Boolean).join(" \xB7 ");
  const bullets = changes.map((change) => {
    const numbers = sources.filter((s) => validSha(s.landedSha) && s.landedSha === change.mergeSha).map((s) => s.number).filter((n) => Number.isSafeInteger(n) && n > 0);
    const links = [...new Set(numbers)].sort((a, b) => a - b).map((n) => ` [#${n}](${root}/pull/${n})`);
    return "- " + prose(change.summary) + links.join("");
  });
  const spec = pkg.name + "@" + pkg.version;
  const delivery = verified ? literal("npm install " + spec) + " \xB7 Registry verified" : literal(spec) + " \xB7 Registry unresolved";
  return ["## " + displayName(contract), detail, bullets.join("\n"), delivery + " \xB7 " + download].filter(Boolean).join("\n\n");
}
__name(section, "section");
function renderRelease(entries, repository, versionPR, approvalDate) {
  const ordered = [...entries].sort((a, b) => compare(a.contract, b.contract));
  const root = "https://github.com/" + repository;
  const sections = ordered.map((entry) => section(entry, root));
  const prefix = root + "/pull/";
  const number = versionPR?.startsWith(prefix) && versionPR.slice(prefix.length);
  const pr = number && /^[1-9]\d*$/.test(number) ? number : void 0;
  if (pr) sections.push(`Approved in [Version Contracts #${number}](${versionPR}).`);
  return { name: title(ordered, approvalDate, pr), notes: sections.join("\n\n") };
}
__name(renderRelease, "renderRelease");

// src/modes/publication-types.ts
function validIdentity({ releaseId, approvalSha }) {
  return validSha(approvalSha) && typeof releaseId === "string" && releaseId.length <= 248 && releaseId.startsWith(approvalSha.slice(0, 7) + "-") && /^[0-9a-f]{7}-[a-z]+-[a-z]+-[a-z]+$/.test(releaseId);
}
__name(validIdentity, "validIdentity");
function validRun(run) {
  return validIdentity(run) && run.mode === "publish" && run.sourceSha === run.approvalSha && /^[\w.-]+\/[\w.-]+$/.test(run.repository) && Number.isSafeInteger(run.runId) && run.runId > 0 && Number.isSafeInteger(run.attempt) && run.attempt > 0;
}
__name(validRun, "validRun");

// src/modes/publication-finalization.ts
function matches(a, b) {
  return a.name === b.name && a.version === b.version;
}
__name(matches, "matches");
function currentReport(input, report) {
  const { run, approvedPackages } = input;
  const keys = ["mode", "repository", "runId", "attempt", "sourceSha", "releaseId", "approvalSha"];
  return validRun(run) && new Set(approvedPackages.map((pkg) => pkg.name)).size === approvedPackages.length && keys.every((key) => report[key] === run[key]) && Array.isArray(report.deliveries) && report.deliveries.length === approvedPackages.length && approvedPackages.every((pkg) => report.deliveries.filter((d) => d && matches(pkg, d)).length === 1);
}
__name(currentReport, "currentReport");
function link(label, value) {
  if (!value || !URL.canParse(value) || /[\s<>]/.test(value)) return "";
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return "";
  return " \xB7 [" + label + "](<" + url.href + ">)";
}
__name(link, "link");
function refresh(body, key, content) {
  const start = "<!-- contractual:" + key + " -->";
  const end = "<!-- /contractual:" + key + " -->";
  const block = [start, content, end].join("\n");
  const left = body.indexOf(start);
  const right = body.indexOf(end, left + start.length);
  if (left < 0 || right < 0) return body ? body + "\n\n" + block : block;
  return body.slice(0, left) + block + body.slice(right + end.length);
}
__name(refresh, "refresh");
async function notify(input, notices, result) {
  if (!input.features.comments || !input.updateComment) return;
  for (const [number, lines] of notices) {
    const comment = input.comments?.find((c) => c.number === number && c.accessible && (c.body.startsWith("<!-- contractual-bot -->") || c.body.startsWith("<!-- contractual:revision-review:v1 -->")));
    if (!comment) continue;
    const body = refresh(comment.body, input.run.releaseId, lines.join("\n"));
    if (body === comment.body) continue;
    if (!input.features.release && !input.links?.release) {
      const { repository, releaseId } = input.run;
      const suffix = link("Release", "https://github.com/" + repository + "/releases/tag/" + releaseId);
      const linked = lines.map((line) => line + suffix).join("\n");
      if (refresh(comment.body, releaseId, linked) === comment.body) continue;
    }
    try {
      const response = await input.updateComment(comment.id, body);
      if (!response.ok) result.feedback.push({ number, error: response.error || "Comment update failed." });
    } catch {
      result.feedback.push({ number, error: "Comment update failed." });
    }
  }
}
__name(notify, "notify");
async function finalizePublication(input) {
  const { report, run, features, release, links, alternative } = input;
  const result = {
    jobs: {
      registry: { requested: true, permissions: { packages: "write" } },
      finalization: { requested: features.release || features.comments, permissions: {} }
    },
    attachments: [],
    verifiedUploads: [],
    creates: [],
    updates: [],
    notes: "",
    feedback: [],
    errors: []
  };
  if (features.release) result.jobs.finalization.permissions.contents = "write";
  if (features.comments) result.jobs.finalization.permissions["pull-requests"] = "write";
  const releasePath = "/" + run.repository + "/releases/tag/" + run.releaseId;
  if (!report || !currentReport(input, report) || features.release && release && (!link("Release", release.url) || new URL(release.url).pathname !== releasePath) || await input.verifyApproval({ releaseId: run.releaseId, approvalSha: run.approvalSha }) !== true) {
    result.errors.push("Cannot verify the publication handoff for this run and approval.");
    return result;
  }
  const entries = [];
  const notices = /* @__PURE__ */ new Map();
  for (const pkg of input.approvedPackages) {
    const { name, version } = pkg;
    const contract = pkg.contract ?? name.split("/").at(-1);
    if (input.gitOnly.includes(contract)) continue;
    const delivery = report.deliveries.find((d) => matches(pkg, d));
    const files = input.archives.filter((a) => matches(pkg, a.package));
    const file = files[0];
    if (file && (files.length !== 1 || !/^[\w.-][\w.+-]*\.tgz$/.test(file.name) || input.archives.filter((a) => a.name === file.name).length !== 1 || !Buffer.isBuffer(file.bytes) || await input.verifyArchive(file) !== true)) {
      result.errors.push("Archive identity conflict.");
      continue;
    }
    const verified = delivery.verified === true && !delivery.error;
    if (verified && delivery.newlyUploaded === true) result.verifiedUploads.push({ name, version });
    if (pkg.disclose === false || file && file.audience !== "same") continue;
    const member = literal(name + "@" + version);
    if (features.release) {
      let download = "Download unavailable";
      if (file && !release?.immutable) {
        result.attachments.push({ name: file.name, bytes: file.bytes });
        const url = `https://github.com/${run.repository}/releases/download/${run.releaseId}/${encodeURIComponent(file.name)}`;
        download = `[Download .tgz](${url})`;
      } else if (verified && alternative?.verified && alternative.audience === "same" && (alternative.package ? matches(pkg, alternative.package) : alternative.url.endsWith("/" + name + "/" + version))) {
        download += link("Registry", alternative.url);
      }
      entries.push({ pkg, contract, verified, download, sources: input.sources?.[contract] ?? [] });
    }
    if (!verified || !features.comments) continue;
    const sources = input.sources?.[contract] ?? [];
    for (const number of new Set(sources.filter((s) => validSha(s.landedSha)).map((s) => s.number))) {
      const lines = notices.get(number) ?? [];
      const packageUrl = links?.package?.endsWith("/" + name + "/" + version) ? links.package : void 0;
      const releaseUrl = links?.release?.endsWith(releasePath) ? links.release : void 0;
      lines.push("- Published " + member + link("Version PR", links?.versionPR) + link("Package", packageUrl) + link("Release", releaseUrl));
      notices.set(number, lines);
    }
  }
  if (features.release && entries.length) {
    const { name, notes } = renderRelease(entries, run.repository, links?.versionPR, input.approvalDate);
    result.notes = notes;
    if (!release) {
      result.creates.push({
        tag_name: run.releaseId,
        name,
        draft: false,
        make_latest: "false",
        body: refresh("", "downloads", result.notes)
      });
    } else if (!release.immutable) {
      const missing = /^([\w.-]+) download missing$/i.exec(release.body);
      const resolved = missing && result.attachments.some((a) => a.name.toLowerCase().split("-").includes(missing[1].toLowerCase()));
      const body = refresh(resolved ? "" : release.body, "downloads", result.notes);
      if (!release.title || body !== release.body) {
        result.updates.push({ id: release.id, url: release.url, body, ...!release.title && { name } });
      }
    }
  }
  await notify(input, notices, result);
  return result;
}
__name(finalizePublication, "finalizePublication");

exports.finalizePublication = finalizePublication;
