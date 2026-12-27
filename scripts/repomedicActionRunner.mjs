#!/usr/bin/env node
/**
 * RepoMedic M6.6 — Reusable GitHub Action Local Runner
 * Executes deterministic static secret/lockfile/OSV/config checks locally inside CI
 * without transmitting private source tarballs or files to RepoMedic servers.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectLockfiles, normalizeDependencies, parsePackageLock, parseRequirementsTxt } from "../src/services/lockfiles.js";
import { scanDependenciesWithOsv } from "../src/services/osvApi.js";
import { sanitizeSecretString } from "../src/lib/api/http.ts";
import { scanFileForSecrets, scanTreeForDangerousSinks } from "../src/lib/index/staticScanner.ts";
import { isBinaryExtension } from "../src/lib/index/tarballFetcher.ts";
import { createAstParserSession, detectAstLanguage } from "../src/lib/index/treeSitterLoader.ts";
import { DEFAULT_REPOMEDIC_CONFIG, isIgnoredRepoPath, MAX_REPOMEDIC_CONFIG_BYTES, parseRepomedicConfigYaml } from "../src/lib/prReview/configParser.ts";
import { formatPrReviewCommentMarkdown, PR_COMMENT_MARKER } from "../src/lib/prReview/githubPublisher.ts";

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", "coverage", "__pycache__", ".venv", "venv"]);
const MAX_LOCAL_FILES = 500;
const MAX_FILE_BYTES = 250 * 1024;
const SEVERITY_RANK = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1, UNKNOWN: 0 };

function collectWorkspaceFiles(rootDir) {
  const results = [];
  function walk(currentDir, relPrefix) {
    if (results.length >= MAX_LOCAL_FILES) return;
    const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= MAX_LOCAL_FILES) break;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(path.join(currentDir, entry.name), rel);
      } else if (entry.isFile()) {
        const stat = fs.statSync(path.join(currentDir, entry.name));
        results.push({ path: rel, fullPath: path.join(currentDir, entry.name), size: stat.size });
      }
    }
  }
  walk(rootDir, "");
  return results;
}

export async function runLocalActionCheck(opts = {}) {
  const env = opts.env || process.env;
  const workspaceDir = path.resolve(opts.workspaceDir || env.REPOMEDIC_INPUT_PATH || env.GITHUB_WORKSPACE || ".");
  const osvOptIn = (opts.osvCheck ?? env.REPOMEDIC_OSV_CHECK ?? "true").toLowerCase() !== "false";
  const annotate = (opts.annotate ?? env.REPOMEDIC_ANNOTATE ?? "true").toLowerCase() !== "false";
  const commentPr = (opts.commentPr ?? env.REPOMEDIC_COMMENT_PR ?? "true").toLowerCase() !== "false";
  const failThreshold = (opts.failOnSeverity || env.REPOMEDIC_FAIL_ON_SEVERITY || "none").toUpperCase();
  const fetchFn = opts.fetchFn || globalThis.fetch;

  const files = collectWorkspaceFiles(workspaceDir);
  const partialReasons = [];
  let partial = files.length >= MAX_LOCAL_FILES;
  if (partial) partialReasons.push("max_local_files_500");

  // Load .repomedic.yml safely
  let config = DEFAULT_REPOMEDIC_CONFIG;
  let configStatus = { found: false, valid: true, error: null };
  const cfgPath = path.join(workspaceDir, ".repomedic.yml");
  if (fs.existsSync(cfgPath)) {
    const stat = fs.statSync(cfgPath);
    if (stat.size > MAX_REPOMEDIC_CONFIG_BYTES) {
      configStatus = { found: true, valid: false, error: ".repomedic.yml exceeds 16 KB limit." };
    } else {
      const parsed = parseRepomedicConfigYaml(fs.readFileSync(cfgPath, "utf8"));
      configStatus = { found: true, valid: parsed.valid, error: parsed.error };
      config = parsed.config;
    }
  }

  const staticFindings = [];
  let filesInspected = 0;
  let astSession = null;
  try {
    astSession = await createAstParserSession();
  } catch {
    astSession = null;
  }
  try {
    for (const f of files) {
      if (isBinaryExtension(f.path) || f.size > MAX_FILE_BYTES) continue;
      const text = fs.readFileSync(f.fullPath, "utf8");
      if (text.includes("\u0000")) continue;
      filesInspected += 1;

      // Mandatory secret checks cannot be bypassed by ignorePaths
      const sec = scanFileForSecrets(f.path, text);
      for (const hit of sec) {
        staticFindings.push({ ...hit, inChangedHunk: false });
      }

      if (!isIgnoredRepoPath(f.path, config.ignorePaths) && astSession) {
        const lang = detectAstLanguage(f.path);
        if (lang) {
          astSession.parseWithTree(lang, text, (tree) => {
            const sinks = scanTreeForDangerousSinks(f.path, lang, text, tree);
            for (const s of sinks) {
              staticFindings.push({ ...s, inChangedHunk: false });
            }
          });
        }
      }
    }
  } finally {
    astSession?.dispose?.();
  }

  // Lockfiles & OSV
  const detected = detectLockfiles(files.map((f) => ({ type: "blob", path: f.path, size: f.size })));
  const parsedLockfiles = [];
  for (const lf of detected.selected) {
    const entry = files.find((f) => f.path === lf.path);
    if (!entry) continue;
    const raw = fs.readFileSync(entry.fullPath, "utf8");
    parsedLockfiles.push(
      lf.ecosystem === "npm" ? parsePackageLock(raw, lf.path) : parseRequirementsTxt(raw, lf.path)
    );
  }
  const inventory = normalizeDependencies(parsedLockfiles);

  let dependencyCheck;
  if (inventory.scannableDependencies.length === 0) {
    dependencyCheck = {
      status: "not_applicable",
      reason: "no_scannable_lockfiles",
      lockfilesChecked: detected.selected.map((s) => s.path),
      changedPackagesCount: 0,
      queriedPackages: 0,
      findings: [],
      message: "No pinned lockfile dependencies detected.",
    };
  } else if (!osvOptIn || !config.dependencyCheck.enabled) {
    dependencyCheck = {
      status: "disabled_by_privacy_policy",
      reason: "osv_lookup_opted_out",
      lockfilesChecked: detected.selected.map((s) => s.path),
      changedPackagesCount: inventory.scannableDependencies.length,
      queriedPackages: 0,
      findings: [],
      message: "OSV vulnerability lookup skipped (opted out).",
    };
  } else {
    const osvRes = await (opts.scanOsvFn || scanDependenciesWithOsv)(inventory, {});
    const st = osvRes?.vulnerabilityScan?.status;
    dependencyCheck = {
      status: st === "failed" || st === "unavailable" ? "failed" : st === "partial" ? "partial" : "completed",
      reason: osvRes?.vulnerabilityScan?.reason || null,
      lockfilesChecked: detected.selected.map((s) => s.path),
      changedPackagesCount: inventory.scannableDependencies.length,
      queriedPackages: osvRes?.vulnerabilityScan?.queriedPackages ?? 0,
      findings: (osvRes?.vulnerabilities || []).map((v) => ({
        evidenceId: `OSV-${v.id}-${v.package}@${v.installedVersion}`,
        advisoryId: String(v.id),
        severity: v.severity || "UNKNOWN",
        ecosystem: v.ecosystem,
        packageName: String(v.package || ""),
        installedVersion: String(v.installedVersion || ""),
        previousVersion: null,
        changeType: "added",
        fixedVersions: Array.isArray(v.fixedVersions) ? v.fixedVersions : [],
        summary: String(v.summary || ""),
        advisoryUrl: v.advisoryUrl || null,
        sourceFile: (Array.isArray(v.sourceFiles) ? v.sourceFiles[0] : null) || detected.selected[0]?.path || "",
        evidenceLevel: "VERIFIED",
      })),
      message: osvRes?.vulnerabilityScan?.message || "OSV check finished.",
    };
  }

  const repoSlug = (env.GITHUB_REPOSITORY || "local/workspace").trim();
  const [owner, repo] = repoSlug.includes("/") ? repoSlug.split("/") : ["local", "workspace"];
  const headSha = (env.GITHUB_SHA || "0000000").trim();
  let prNumber = Number.parseInt(env.REPOMEDIC_PR_NUMBER || "", 10);
  if (!Number.isFinite(prNumber) && env.GITHUB_EVENT_PATH && fs.existsSync(env.GITHUB_EVENT_PATH)) {
    try {
      const evt = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
      if (typeof evt?.pull_request?.number === "number") prNumber = evt.pull_request.number;
    } catch {
      // ignore invalid event payload
    }
  }

  const report = {
    owner,
    repo,
    prNumber: Number.isFinite(prNumber) ? prNumber : 0,
    headSha,
    partial,
    partialReasons,
    filesInspected,
    totalFilesChanged: files.length,
    staticFindings,
    dependencyCheck,
    configStatus,
    config,
    aiSummary: null,
  };

  const markdown = formatPrReviewCommentMarkdown(report);
  const annotations = [];
  for (const f of staticFindings) {
    const level = f.severity === "CRITICAL" || f.severity === "HIGH" ? "error" : "warning";
    const lineMsg = sanitizeSecretString(`::${level} file=${f.filePath},line=${f.startLine}::[STATIC] [${f.ruleId}] (${f.id}) ${f.title}: ${f.maskedSnippet}`);
    annotations.push(lineMsg);
    if (annotate && !opts.silent) console.log(lineMsg);
  }
  for (const v of dependencyCheck.findings) {
    const level = v.severity === "CRITICAL" || v.severity === "HIGH" ? "error" : "warning";
    const lineMsg = sanitizeSecretString(`::${level} file=${v.sourceFile || "package-lock.json"},line=1::[VERIFIED] [${v.advisoryId}] ${v.packageName}@${v.installedVersion} (${v.severity})`);
    annotations.push(lineMsg);
    if (annotate && !opts.silent) console.log(lineMsg);
  }

  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }
  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      env.GITHUB_OUTPUT,
      `findings-count=${staticFindings.length}\nosv-count=${dependencyCheck.findings.length}\n`
    );
  }

  const ghToken = (opts.githubToken ?? env.REPOMEDIC_GITHUB_TOKEN ?? "").trim();
  let commentPosted = false;
  if (commentPr && ghToken && Number.isFinite(prNumber) && prNumber > 0 && repoSlug.includes("/")) {
    const ghHeaders = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${ghToken}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    const commentsUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${prNumber}/comments?per_page=100`;
    const existingRes = await fetchFn(commentsUrl, { headers: ghHeaders });
    let existingId = null;
    if (existingRes.ok) {
      const list = await existingRes.json();
      const found = Array.isArray(list) ? list.find((c) => typeof c?.body === "string" && c.body.includes(PR_COMMENT_MARKER)) : null;
      if (found && typeof found.id === "number") existingId = found.id;
    }
    if (existingId != null) {
      const r = await fetchFn(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${existingId}`,
        { method: "PATCH", headers: ghHeaders, body: JSON.stringify({ body: markdown }) }
      );
      commentPosted = r.ok;
    } else {
      const r = await fetchFn(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${prNumber}/comments`,
        { method: "POST", headers: ghHeaders, body: JSON.stringify({ body: markdown }) }
      );
      commentPosted = r.ok;
    }
  }

  let thresholdExceeded = false;
  if (failThreshold in SEVERITY_RANK) {
    const minRank = SEVERITY_RANK[failThreshold];
    const all = [...staticFindings, ...dependencyCheck.findings];
    thresholdExceeded = all.some((item) => (SEVERITY_RANK[item.severity] ?? 0) >= minRank);
  }

  return {
    staticFindings,
    dependencyCheck,
    markdown,
    annotations,
    commentPosted,
    thresholdExceeded,
    uploadedSourceToRemoteServer: false,
  };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  runLocalActionCheck()
    .then((res) => {
      if (res.thresholdExceeded) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(sanitizeSecretString(err?.message || "RepoMedic action failed"));
      process.exitCode = 1;
    });
}
