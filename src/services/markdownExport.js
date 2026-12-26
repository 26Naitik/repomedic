/**
 * RepoMedic M1.7 — Pure Client-Side Markdown Report Generator
 * Deterministically formats the latest live Dashboard analysis into sanitized Markdown.
 * Preserves explicit evidence levels, partial/sampled caveats, confidence metrics,
 * and unmeasured/unavailable states without ever fabricating zeros or leaking secrets.
 */

export const MAX_EXPORTED_VULNERABILITIES = 50;

const SEVERITY_RANK = new Map([
  ["CRITICAL", 4],
  ["HIGH", 3],
  ["MEDIUM", 2],
  ["LOW", 1],
  ["UNKNOWN", 0],
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function stripControlChars(str) {
  let out = "";
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    ) {
      continue;
    }
    out += str[i];
  }
  return out;
}

/**
 * Sanitize untrusted external URLs so Markdown links only allow HTTP/HTTPS
 * and cannot break out of `[label](url)` syntax.
 */
export function sanitizeMarkdownUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = stripControlChars(rawUrl).trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.href
      .replace(/ /g, "%20")
      .replace(/\(/g, "%28")
      .replace(/\)/g, "%29")
      .replace(/\[/g, "%5B")
      .replace(/\]/g, "%5D")
      .replace(/</g, "%3C")
      .replace(/>/g, "%3E")
      .replace(/"/g, "%22")
      .replace(/'/g, "%27")
      .replace(/`/g, "%60");
  } catch {
    return null;
  }
}

/**
 * Escape untrusted repository / advisory text so it cannot inject raw HTML,
 * Markdown headings, tables, links, or fenced code blocks.
 */
export function escapeMarkdownText(value, { singleLine = true } = {}) {
  if (value === null || value === undefined) return "";
  let str = stripControlChars(String(value));
  str = str.replace(/\r\n?/g, "\n");

  const escapeLine = (line) => {
    let safe = line
      .replace(/\\/g, "\\\\")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/`/g, "\\`")
      .replace(/\*/g, "\\*")
      .replace(/(?<![a-zA-Z0-9])_|_(?![a-zA-Z0-9])/g, "\\_")
      .replace(/\[/g, "\\[")
      .replace(/\]/g, "\\]")
      .replace(/\|/g, "\\|")
      .replace(/~/g, "\\~")
      .replace(/!/g, "\\!")
      .replace(/#/g, "\\#");

    safe = safe.replace(/^(\s*)([-+])\s/, "$1\\$2 ");
    safe = safe.replace(/^(\s*\d+)\.\s/, "$1\\. ");
    return safe;
  };

  if (singleLine) {
    return escapeLine(str.replace(/[\n\t]+/g, " ").trim());
  }

  return str
    .split("\n")
    .map((line) => escapeLine(line.trimEnd()))
    .join("  \n")
    .trim();
}

/** Escape arbitrary untrusted text cleanly for a single Markdown table cell. */
export function escapeMarkdownTableCell(value, fallback = "—") {
  if (value === null || value === undefined) return fallback;
  const escaped = escapeMarkdownText(value, { singleLine: true });
  return escaped || fallback;
}

/** Escape untrusted text safely inside a Markdown inline code span without adding literal backslashes. */
export function escapeMarkdownCodeSpan(value, fallback = "—") {
  if (value === null || value === undefined) return `\`${fallback}\``;
  const cleaned = stripControlChars(String(value))
    .replace(/[\r\n\t]+/g, " ")
    .replace(/`/g, "'")
    .trim();
  return `\`${cleaned || fallback}\``;
}

/** Render an escaped Markdown hyperlink only for valid HTTP/HTTPS URLs. */
export function formatMarkdownLink(label, rawUrl) {
  const safeLabel = escapeMarkdownText(label || rawUrl || "", { singleLine: true });
  const safeUrl = sanitizeMarkdownUrl(rawUrl);
  if (!safeUrl || !safeLabel) return safeLabel;
  return `[${safeLabel}](${safeUrl})`;
}

/** Build a safe `.md` download filename from repository identity. */
export function getMarkdownFilename(repoName) {
  const raw = typeof repoName === "string" ? repoName.trim() : "";
  const slug = raw
    .replace(/\//g, "-")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return slug ? `repomedic-${slug}.md` : "repomedic-report.md";
}

function formatInteger(val, fallback = "Unavailable") {
  return isFiniteNumber(val) ? Math.round(val).toLocaleString("en-US") : fallback;
}

function formatHours(hours) {
  if (!isFiniteNumber(hours)) return "Unavailable";
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  if (hours < 48) return `${Math.round(hours * 10) / 10}h`;
  return `${Math.round((hours / 24) * 10) / 10}d`;
}

function formatBoolFlag(value) {
  if (value === true) return "Yes";
  if (value === false) return "No";
  return "Unknown";
}

function renderScoreSummaryRow(label, detail, { fallbackStatus = "unavailable" } = {}) {
  if (!isPlainObject(detail)) {
    return `| ${escapeMarkdownTableCell(label)} | Unavailable | ${escapeMarkdownTableCell(fallbackStatus)} | — | — |`;
  }
  const status = detail.status || fallbackStatus;
  const scoreDisplay = isFiniteNumber(detail.score)
    ? `${Math.round(detail.score)} / 100`
    : status === "not_measured"
      ? "Not measured"
      : status === "calculating"
        ? "Calculating…"
        : status === "insufficient_data"
          ? "Insufficient data"
          : "Unavailable";

  const coverageDisplay =
    isFiniteNumber(detail.availableWeight) && isFiniteNumber(detail.eligibleMaxWeight)
      ? `${detail.availableWeight}/${detail.eligibleMaxWeight}`
      : isFiniteNumber(detail.availableWeight) && isFiniteNumber(detail.maxWeight)
        ? `${detail.availableWeight}/${detail.maxWeight}`
        : "—";

  const confidenceDisplay = isFiniteNumber(detail.confidencePct)
    ? `${detail.confidencePct}%${detail.confidenceLabel ? ` (${detail.confidenceLabel})` : ""}`
    : "—";

  return `| ${escapeMarkdownTableCell(label)} | ${escapeMarkdownTableCell(scoreDisplay)} | ${escapeMarkdownTableCell(status)} | ${escapeMarkdownTableCell(coverageDisplay)} | ${escapeMarkdownTableCell(confidenceDisplay)} |`;
}

function renderFactorTable(title, detail) {
  if (!isPlainObject(detail) || !Array.isArray(detail.factors) || detail.factors.length === 0) {
    return [];
  }
  const lines = [
    `### ${escapeMarkdownText(title)}`,
    "",
    "| Factor | Source | Evidence | Earned / Max | Status | Details |",
    "| :--- | :--- | :--- | :--- | :--- | :--- |",
  ];
  for (const f of detail.factors) {
    if (!isPlainObject(f)) continue;
    const pts = isFiniteNumber(f.earned)
      ? `${f.earned}/${f.max ?? "—"}`
      : `—/${f.max ?? "—"}`;
    lines.push(
      `| ${escapeMarkdownTableCell(f.label || f.key)} | ${escapeMarkdownTableCell(f.source || "github")} | ${escapeMarkdownTableCell(f.evidenceLevel || "—")} | ${escapeMarkdownTableCell(pts)} | ${escapeMarkdownTableCell(f.status || "unavailable")} | ${escapeMarkdownTableCell(f.reason)} |`
    );
  }
  lines.push("");
  return lines;
}

function sortVulnerabilitiesForExport(vulns = []) {
  return [...vulns]
    .filter((v) => isPlainObject(v) && typeof v.id === "string" && v.id.trim())
    .sort((a, b) => {
      const sevA = SEVERITY_RANK.get(String(a.severity || "UNKNOWN").toUpperCase()) ?? 0;
      const sevB = SEVERITY_RANK.get(String(b.severity || "UNKNOWN").toUpperCase()) ?? 0;
      if (sevB !== sevA) return sevB - sevA;
      const directA = a.isDirect === true;
      const directB = b.isDirect === true;
      if (directA !== directB) return directA ? -1 : 1;
      const pkgCmp = String(a.package || "").localeCompare(String(b.package || ""), "en");
      if (pkgCmp !== 0) return pkgCmp;
      return String(a.id).localeCompare(String(b.id), "en");
    });
}

/**
 * Generate a complete, sanitized Markdown diagnostic report from the live
 * `buildAnalysis()` payload. Never accesses browser storage, tokens, or `_raw`.
 */
export function formatMarkdownReport(
  analysis,
  { isPrivate = false, generatedAt = null, triageByEvidenceId = null } = {}
) {
  if (!isPlainObject(analysis)) {
    return "# RepoMedic Diagnostic Report\n\n> Report unavailable: no repository analysis data provided.\n";
  }

  const repoIsPrivate = isPrivate === true || analysis.isPrivate === true;
  const repoName = typeof analysis.repoName === "string" && analysis.repoName.trim()
    ? analysis.repoName.trim()
    : "unknown/repository";
  const repoDisplay = analysis.repoUrl
    ? formatMarkdownLink(repoName, analysis.repoUrl)
    : escapeMarkdownText(repoName);

  const scoreDetails = isPlainObject(analysis.scoreDetails) ? analysis.scoreDetails : {};
  const scoreStatus = isPlainObject(analysis.scoreStatus) ? analysis.scoreStatus : {};
  const vs = isPlainObject(analysis.vulnerabilityScan) ? analysis.vulnerabilityScan : {};
  const sc = isPlainObject(analysis.scorecard) ? analysis.scorecard : {};
  const mm = isPlainObject(analysis.maintenanceMetrics) ? analysis.maintenanceMetrics : {};
  const arch = isPlainObject(analysis.architecture) ? analysis.architecture : {};
  const codeMetrics = isPlainObject(analysis.codeMetrics) ? analysis.codeMetrics : {};
  const depInv = isPlainObject(analysis.dependencyInventory) ? analysis.dependencyInventory : null;

  const hasInFlightChecks =
    vs.status === "scanning" ||
    vs.status === "interrupted" ||
    sc.status === "loading" ||
    sc.status === "interrupted" ||
    mm.detailsStatus === "loading" ||
    mm.detailsStatus === "interrupted" ||
    scoreDetails.security?.isUpdating === true;

  const lines = [];
  lines.push(`# RepoMedic Diagnostic Report — ${escapeMarkdownText(repoName)}`);
  lines.push("");

  if (repoIsPrivate) {
    lines.push(
      "> **Private Repository Warning (Local Export Only):** Generated strictly in your browser from a private repository. Do not publish or share externally without reviewing contents."
    );
    lines.push("");
  }

  if (hasInFlightChecks) {
    lines.push(
      "> **Incomplete Scan Notice:** One or more asynchronous checks (OSV, OpenSSF Scorecard, or Maintenance Details) were still running or interrupted when this report was exported. Unfinished checks are explicitly marked and never coerced to `0`."
    );
    lines.push("");
  }

  if (analysis.fileTreeState === "truncated") {
    lines.push(
      "> **Truncated Git Tree Disclosure (`fileTreeState: truncated`):** GitHub truncated the repository tree response. File-tree hygiene checks and lockfile discovery reflect a partial tree subset."
    );
    lines.push("");
  }

  // ── Repository Metadata ──
  lines.push("## Repository Snapshot");
  lines.push("");
  lines.push("| Field | Value | Evidence |");
  lines.push("| :--- | :--- | :--- |");
  lines.push(`| Repository | ${repoDisplay} | VERIFIED |`);
  lines.push(
    `| Visibility | ${repoIsPrivate ? "Private Repository (Local Export Only)" : "Public Repository"} | VERIFIED |`
  );
  lines.push(`| Default Branch | ${escapeMarkdownTableCell(analysis.defaultBranch)} | VERIFIED |`);
  lines.push(`| Head Commit SHA | ${escapeMarkdownTableCell(analysis.lastCommitSha, "Unavailable")} | VERIFIED |`);
  lines.push(`| Analyzed At | ${escapeMarkdownTableCell(analysis.analyzedAt || generatedAt, "Unavailable")} | VERIFIED |`);
  lines.push(`| Scoring Engine | ${escapeMarkdownTableCell(analysis.scoringVersion || "v2.0")} | HEURISTIC |`);
  lines.push(`| Git Tree Coverage | ${escapeMarkdownTableCell(analysis.fileTreeState || "unavailable")} | VERIFIED |`);
  lines.push(`| Stars / Forks / Watchers | ${formatInteger(analysis.stars)} / ${formatInteger(analysis.forks)} / ${formatInteger(analysis.watchers)} | VERIFIED |`);
  lines.push(`| Open Issues | ${formatInteger(analysis.openIssues)} | VERIFIED |`);
  const contributorsText = isFiniteNumber(analysis.contributors)
    ? `${formatInteger(analysis.contributors)} (${analysis.contributorCountDetail || analysis.contributorsStatus || "available"})`
    : `Unavailable (${analysis.contributorCountDetail || analysis.contributorsStatus || "unavailable"})`;
  lines.push(`| Contributors | ${escapeMarkdownTableCell(contributorsText)} | VERIFIED |`);
  lines.push(`| License / Primary Language | ${escapeMarkdownTableCell(analysis.license)} / ${escapeMarkdownTableCell(analysis.language)} | VERIFIED |`);
  if (isPlainObject(analysis.requestBudget)) {
    const rb = analysis.requestBudget;
    const budgetParts = [`${formatInteger(rb.used, "0")}/${formatInteger(rb.limit, "0")} requests used`];
    if (isFiniteNumber(rb.cacheHits304) && rb.cacheHits304 > 0) {
      budgetParts.push(`${formatInteger(rb.cacheHits304, "0")} via HTTP 304 cache`);
    }
    if (isFiniteNumber(rb.skippedCount) && rb.skippedCount > 0) {
      budgetParts.push(`${formatInteger(rb.skippedCount, "0")} skipped${rb.quotaExhausted ? " (rate limit exhausted)" : " (budget cap)"}`);
    }
    lines.push(`| GitHub API Budget | ${escapeMarkdownTableCell(budgetParts.join(" · "))} | VERIFIED |`);
  }
  lines.push("");

  // ── Scores & Confidence ──
  lines.push("## Scores & Confidence Summary");
  lines.push("");
  lines.push("| Dimension | Score | Status | Weight Coverage | Confidence |");
  lines.push("| :--- | :--- | :--- | :--- | :--- |");
  lines.push(
    renderScoreSummaryRow("Health Score", scoreDetails.health || {
      score: analysis.healthScore,
      status: scoreStatus.health || "insufficient_data",
    })
  );
  lines.push(
    renderScoreSummaryRow(
      `Risk Score${analysis.riskLevel ? ` (${analysis.riskLevel})` : ""}`,
      scoreDetails.risk || {
        score: analysis.riskScore,
        status: scoreStatus.risk || "insufficient_data",
      }
    )
  );
  lines.push(
    renderScoreSummaryRow("Security Score", scoreDetails.security || {
      score: analysis.securityScore,
      status: scoreStatus.security || "not_measured",
    }, { fallbackStatus: "not_measured" })
  );
  lines.push(
    renderScoreSummaryRow("Maintainability", scoreDetails.maintainability || {
      score: analysis.maintainabilityScore ?? null,
      status: scoreStatus.maintainability || "not_measured",
    }, { fallbackStatus: "not_measured" })
  );
  lines.push(
    renderScoreSummaryRow("Performance", scoreDetails.performance || {
      score: analysis.performanceScore ?? null,
      status: scoreStatus.performance || "not_measured",
    }, { fallbackStatus: "not_measured" })
  );
  const onboardingText = isFiniteNumber(analysis.onboardingComplexity)
    ? `${analysis.onboardingComplexity} / 5`
    : "Unavailable";
  lines.push(
    `| Onboarding Complexity | ${escapeMarkdownTableCell(onboardingText)} | ${isFiniteNumber(analysis.onboardingComplexity) ? "measured" : "unavailable"} | — | — |`
  );
  lines.push("");

  if (scoreDetails.health?.optionalRequested === false) {
    lines.push(
      `- **Health Core Weighting:** Optional on-demand maintenance metrics have not been requested, so Health is evaluated over the \`${scoreDetails.health.eligibleMaxWeight ?? 75}/100\` core weights without penalizing confidence for unrequested endpoints.`
    );
  }

  for (const [dimLabel, dimObj] of [
    ["Health", scoreDetails.health],
    ["Risk", scoreDetails.risk],
    ["Security", scoreDetails.security],
  ]) {
    if (dimObj?.reason) {
      lines.push(`- **${dimLabel} Note:** ${escapeMarkdownText(dimObj.reason)}`);
    }
    if (Array.isArray(dimObj?.confidencePenalties) && dimObj.confidencePenalties.length > 0) {
      lines.push(
        `- **${dimLabel} Confidence Deductions:** ${dimObj.confidencePenalties.map((p) => escapeMarkdownText(p)).join("; ")}`
      );
    }
  }
  lines.push("");

  // ── Score Factor Breakdown ──
  const factorLines = [
    ...renderFactorTable("Health Factors", scoreDetails.health),
    ...renderFactorTable("Risk Factors", scoreDetails.risk),
    ...renderFactorTable("Security Factors", scoreDetails.security),
  ];
  if (factorLines.length > 0) {
    lines.push("## Score Factor Breakdown");
    lines.push("");
    lines.push(...factorLines);
  }

  // ── OSV Vulnerabilities ──
  lines.push("## Dependency Vulnerabilities (OSV.dev)");
  lines.push("");
  const osvStatus = vs.status || "not_scanned";
  const osvEvidence = vs.evidenceLevel || (osvStatus === "completed" || osvStatus === "partial" ? "VERIFIED" : "unavailable");
  lines.push(`- **Scan Status:** ${escapeMarkdownCodeSpan(osvStatus)} (Evidence: ${escapeMarkdownCodeSpan(osvEvidence)})`);
  if (vs.message) {
    lines.push(`- **Summary:** ${escapeMarkdownText(vs.message)}`);
  }
  if (vs.reason) {
    lines.push(`- **Reason:** ${escapeMarkdownCodeSpan(vs.reason)}`);
  }
  lines.push(
    `- **Package Coverage:** ${formatInteger(vs.queriedPackages, "0")} exact lockfile dependencies queried | ${formatInteger(vs.unpinnedPackages, "0")} unpinned/non-exact dependencies skipped`
  );
  if (depInv && isPlainObject(depInv.summary)) {
    lines.push(
      `- **Lockfile Inventory:** ${formatInteger(depInv.summary.totalLockfilesParsed, "0")}/${formatInteger(depInv.summary.totalLockfilesDetected, "0")} supported lockfile(s) parsed (${escapeMarkdownText(depInv.status || "unknown")})`
    );
  }
  lines.push("");

  const sortedVulns = sortVulnerabilitiesForExport(analysis.vulnerabilities);
  if (sortedVulns.length > 0) {
    const displayedVulns = sortedVulns.slice(0, MAX_EXPORTED_VULNERABILITIES);
    const omittedCount = sortedVulns.length - displayedVulns.length;

    lines.push(
      "| Advisory | Aliases | Package | Scope | Severity (CVSS) | Fixed Versions | Evidence |"
    );
    lines.push("| :--- | :--- | :--- | :--- | :--- | :--- | :--- |");

    for (const v of displayedVulns) {
      const advisoryLink = v.advisoryUrl
        ? formatMarkdownLink(v.id, v.advisoryUrl)
        : escapeMarkdownTableCell(v.id);
      const aliases = [...(Array.isArray(v.cveIds) ? v.cveIds : []), ...(Array.isArray(v.ghsaIds) ? v.ghsaIds : [])]
        .filter((alias) => alias !== v.id)
        .slice(0, 3)
        .join(", ");
      const versionStr = v.installedVersion || v.version || "unknown";
      const pkgDisplay = `${v.ecosystem ? `${v.ecosystem}:` : ""}${v.package || "unknown"}@${versionStr}`;
      const relationDisplay =
        v.isDirect === true ? "Direct" : v.isDirect === false ? "Transitive" : "Unknown";
      const sevDisplay = isFiniteNumber(v.cvssScore)
        ? `${v.severity || "UNKNOWN"} (${v.cvssScore})`
        : v.severity || "UNKNOWN";
      const fixedDisplay =
        Array.isArray(v.fixedVersions) && v.fixedVersions.length > 0
          ? v.fixedVersions.slice(0, 4).join(", ")
          : "None listed";
      const evDisplay = `${v.evidenceLevel || "VERIFIED"}${v.detailStatus === "partial_detail_unavailable" ? " (detail partial)" : ""}`;

      lines.push(
        `| ${advisoryLink} | ${escapeMarkdownTableCell(aliases || "—")} | ${escapeMarkdownTableCell(pkgDisplay)} | ${escapeMarkdownTableCell(relationDisplay)} | ${escapeMarkdownTableCell(sevDisplay)} | ${escapeMarkdownTableCell(fixedDisplay)} | ${escapeMarkdownTableCell(evDisplay)} |`
      );
    }
    lines.push("");

    if (omittedCount > 0) {
      lines.push(
        `> Showing top **${MAX_EXPORTED_VULNERABILITIES}** of **${sortedVulns.length}** OSV advisories (sorted by severity and direct-dependency priority); **${omittedCount}** additional advisory/advisories omitted for readability. Download the JSON export for the complete list.`
      );
      lines.push("");
    }
  } else if (osvStatus === "completed" || osvStatus === "partial") {
    lines.push(
      `No known OSV advisories matched the **${formatInteger(vs.queriedPackages, "0")}** queried exact lockfile dependencies.`
    );
    lines.push("");
  } else {
    lines.push("Vulnerability findings are not listed because the OSV scan has not completed cleanly.");
    lines.push("");
  }

  // ── OpenSSF Scorecard ──
  lines.push("## OpenSSF Scorecard");
  lines.push("");
  const scStatus = sc.status || "not_requested";
  lines.push(
    `- **Status:** ${escapeMarkdownCodeSpan(scStatus)} (Evidence: ${escapeMarkdownCodeSpan(sc.evidenceLevel || "unavailable")})`
  );
  const scScoreText = isFiniteNumber(sc.score) ? `${sc.score} / 10` : "Unavailable";
  lines.push(`- **Aggregate Score:** ${escapeMarkdownTableCell(scScoreText)}`);
  if (sc.evaluatedChecks || sc.inconclusiveChecks) {
    lines.push(
      `- **Checks Evaluated:** ${formatInteger(sc.evaluatedChecks, "0")} verified | ${formatInteger(sc.inconclusiveChecks, "0")} inconclusive (-1) | ${formatInteger(sc.totalChecks, "0")} total`
    );
  }
  if (sc.date || sc.indexedCommit) {
    lines.push(
      `- **Indexed Evaluation:** ${escapeMarkdownText(sc.date || "Unknown date")} (Commit: ${escapeMarkdownCodeSpan(sc.indexedCommit || "Unavailable")})`
    );
  }
  if (sc.message) {
    lines.push(`- **Note:** ${escapeMarkdownText(sc.message)}`);
  }
  lines.push("");

  if (Array.isArray(sc.checks) && sc.checks.length > 0) {
    lines.push("| Check | Score | Status | Evidence | Reason |");
    lines.push("| :--- | :--- | :--- | :--- | :--- |");
    for (const chk of sc.checks) {
      if (!isPlainObject(chk)) continue;
      const chkScore =
        chk.status === "inconclusive" || !isFiniteNumber(chk.score)
          ? "Inconclusive (-1)"
          : `${chk.score} / 10`;
      const chkName = chk.documentationUrl
        ? formatMarkdownLink(chk.name, chk.documentationUrl)
        : escapeMarkdownTableCell(chk.name);
      lines.push(
        `| ${chkName} | ${escapeMarkdownTableCell(chkScore)} | ${escapeMarkdownTableCell(chk.status || "unknown")} | ${escapeMarkdownTableCell(chk.evidenceLevel || "—")} | ${escapeMarkdownTableCell(chk.reason)} |`
      );
    }
    lines.push("");
  }

  // ── Maintenance & Governance Metrics ──
  lines.push("## Maintenance & Governance Metrics");
  lines.push("");
  const mmStatus = mm.status || "initial";
  const detailsStatus = mm.detailsStatus || "not_requested";
  lines.push(
    `- **Collection Status:** ${escapeMarkdownCodeSpan(mmStatus)} (On-demand details: ${escapeMarkdownCodeSpan(detailsStatus)})`
  );
  if (mm.detailsError) {
    lines.push(`- **Error Note:** ${escapeMarkdownText(mm.detailsError)}`);
  }
  lines.push("");
  lines.push("| Metric | Value | Status | Evidence & Sample Scope |");
  lines.push("| :--- | :--- | :--- | :--- |");

  const lifetimeBf = mm.contributorConcentration?.lifetime;
  const recentBf = mm.contributorConcentration?.recentSample;
  if (lifetimeBf?.status === "available") {
    lines.push(
      `| Bus Factor (50% threshold) | ${lifetimeBf.busFactor50} contributor(s) (Top 1: ${lifetimeBf.top1SharePct}%) | available | VERIFIED (lifetime across ${lifetimeBf.contributorCount} contributors) |`
    );
  } else if (recentBf?.status === "available") {
    lines.push(
      `| Bus Factor (50% threshold) | ${recentBf.busFactor50} author(s) (Top 1: ${recentBf.top1SharePct}%) | sampled | sampled (latest ${recentBf.sampleSize} default-branch commits; lifetime ${escapeMarkdownTableCell(lifetimeBf?.reason || "unavailable")}) |`
    );
  } else {
    lines.push(
      `| Bus Factor (50% threshold) | Unavailable | unavailable | ${escapeMarkdownTableCell(lifetimeBf?.reason || recentBf?.reason || "unavailable")} |`
    );
  }

  const pr = mm.pullRequestMetrics;
  const prValue =
    isFiniteNumber(pr?.mergeRatePct)
      ? `${pr.mergeRatePct}% merged (median ${formatHours(pr.medianMergeLatencyHours)})`
      : "Unavailable";
  const prNote =
    pr?.sampleSize > 0
      ? `${pr.evidenceLevel || "sampled"} (sample: ${pr.sampleSize} closed PRs${pr.excludedCount ? `; ${pr.excludedCount} invalid excluded` : ""})`
      : pr?.reason || pr?.status || "not_requested";
  lines.push(
    `| Pull Request Merge Rate | ${escapeMarkdownTableCell(prValue)} | ${escapeMarkdownTableCell(pr?.status || "not_requested")} | ${escapeMarkdownTableCell(prNote)} |`
  );

  const issueClose = mm.issueCloseLatency;
  lines.push(
    `| Issue Close Latency (Median) | ${escapeMarkdownTableCell(formatHours(issueClose?.medianHours))} | ${escapeMarkdownTableCell(issueClose?.status || "not_requested")} | ${escapeMarkdownTableCell(issueClose?.sampleSize > 0 ? `${issueClose.evidenceLevel || "sampled"} (${issueClose.sampleSize} closed non-PR issues)` : issueClose?.reason || issueClose?.status || "not_requested")} |`
  );

  const stale = mm.staleIssueRatio;
  const staleValue =
    isFiniteNumber(stale?.staleRatioPct)
      ? `${stale.staleRatioPct}% stale (>90d)`
      : "Unavailable";
  const staleScope =
    stale?.reason === "zero_open_issues_confirmed"
      ? "VERIFIED (0 open issues confirmed)"
      : stale?.sampleSize > 0
        ? `${stale.evidenceLevel || "sampled"} (${stale.staleCount}/${stale.sampleSize} non-PR issues out of ${stale.rawItemsInspected} oldest open items${stale.isLimitedEvidence ? "; limited evidence" : ""})`
        : stale?.reason || stale?.status || "not_requested";
  lines.push(
    `| Stale Open Issue Ratio | ${escapeMarkdownTableCell(staleValue)} | ${escapeMarkdownTableCell(stale?.status || "not_requested")} | ${escapeMarkdownTableCell(staleScope)} |`
  );

  const rel = mm.releaseCadence;
  const relValue = isFiniteNumber(rel?.releaseCount)
    ? rel.releaseCount === 0
      ? "0 releases"
      : `${rel.releaseCount} releases (latest: ${rel.latestReleaseTag || "untagged"}; median interval: ${isFiniteNumber(rel.medianCadenceDays) ? `${rel.medianCadenceDays}d` : "N/A"})`
    : "Unavailable";
  lines.push(
    `| Release Cadence | ${escapeMarkdownTableCell(relValue)} | ${escapeMarkdownTableCell(rel?.status || "not_requested")} | ${escapeMarkdownTableCell(rel?.evidenceLevel || rel?.reason || rel?.status || "not_requested")} |`
  );

  const comm = mm.communityProfile;
  const commValue = isFiniteNumber(comm?.healthPercentage)
    ? `${comm.healthPercentage}% GitHub community profile`
    : "Unavailable";
  lines.push(
    `| Community Profile | ${escapeMarkdownTableCell(commValue)} | ${escapeMarkdownTableCell(comm?.status || "not_requested")} | ${escapeMarkdownTableCell(comm?.evidenceLevel || comm?.reason || comm?.status || "not_requested")} |`
  );

  lines.push(
    `| Issue First-Response Latency | Unavailable | ${escapeMarkdownTableCell(mm.issueFirstResponseLatency?.status || "unavailable")} | ${escapeMarkdownTableCell(mm.issueFirstResponseLatency?.reason || "requires_per_item_comment_fetches")} |`
  );
  lines.push(
    `| PR First-Response Latency | Unavailable | ${escapeMarkdownTableCell(mm.prFirstResponseLatency?.status || "unavailable")} | ${escapeMarkdownTableCell(mm.prFirstResponseLatency?.reason || "requires_per_item_comment_fetches")} |`
  );
  lines.push("");

  // ── Architecture, Tech Stack & Code Metrics ──
  lines.push("## Architecture, Tech Stack & Code Metrics");
  lines.push("");
  const hygieneSuffix = arch.isTruncated ? " (sampled from truncated tree)" : "";
  lines.push(
    `- **Structure (\`HEURISTIC\`):** ${escapeMarkdownText(arch.type || "Unknown")} — ${escapeMarkdownText(arch.pattern || "Unknown")}`
  );
  lines.push(
    `- **Repository Hygiene (\`HEURISTIC\`${escapeMarkdownText(hygieneSuffix)}):** Tests: ${formatBoolFlag(arch.hasTests)}${!arch.hasTests && arch.hasTestConfig ? " (test config found, no test files)" : ""} | CI/CD: ${formatBoolFlag(arch.hasCI)} | Docs: ${formatBoolFlag(arch.hasDocs)} | Docker: ${formatBoolFlag(arch.hasDocker)}`
  );
  lines.push(
    `- **Commit Activity (${escapeMarkdownCodeSpan(analysis.commitActivityDetail || analysis.commitActivityStatus || "unavailable")}):** ${analysis.commitActivityStatus === "available" ? `${Array.isArray(analysis.commitActivity) ? analysis.commitActivity.length : 0} weekly buckets (VERIFIED)` : "Unavailable"}`
  );
  lines.push(
    `- **Files & Estimated Volume:** Total files in tree: ${isFiniteNumber(codeMetrics.totalFiles) ? `${formatInteger(codeMetrics.totalFiles)} (${codeMetrics.status?.totalFiles || "complete"})` : "Unavailable"} | Estimated LOC: ${codeMetrics.totalLines ? `${escapeMarkdownText(codeMetrics.totalLines)} (HEURISTIC repo-size estimate)` : "Unavailable"}`
  );
  lines.push(
    analysis.staticCodeIndex
      ? "- **Unmeasured Code Metrics (`not_measured`):** Test Coverage, Code Duplication, Technical Debt, and Lint Errors require CI/tooling runs (Cyclomatic Complexity and Average File Size are reported under Static AST Code Index below)."
      : "- **Unmeasured Static Code Metrics (`not_measured`):** Test Coverage, Code Duplication, Cyclomatic Complexity, Technical Debt, Average File Size, and Lint Errors require AST/code analysis (planned in Phase 3)."
  );

  if (Array.isArray(analysis.techStack) && analysis.techStack.length > 0) {
    lines.push("");
  lines.push(
    `- **Languages (\`VERIFIED\`):** ${analysis.techStack
      .slice(0, 10)
      .map((t) => `${escapeMarkdownText(t.name)} (${isFiniteNumber(t.pct) ? `${t.pct}%` : "?"})`)
      .join(", ")}`
  );
  }

  // ── Phase 3 Static AST Code Index & Scanner (if run) ──
  const staticIdx = analysis.staticCodeIndex;
  if (isPlainObject(staticIdx) && isPlainObject(staticIdx.stats) && isPlainObject(staticIdx.codeMetrics)) {
    const s = staticIdx.stats;
    const cm = staticIdx.codeMetrics;
    lines.push("");
    lines.push("## Static AST Code Index & Security Scanner (`STATIC`)");
    lines.push("");
    if (staticIdx.partial) {
      lines.push(
        `- **Partial Index Notice:** Bounded resource limits were reached (${escapeMarkdownText((staticIdx.partialReasons || []).join(", ") || "limits_enforced")}).`
      );
    }
    lines.push(
      `- **Indexed Scope (\`STATIC\`):** ${formatInteger(s.indexedFilesCount)} files (${formatInteger(cm.totalLines)} LOC) | AST Import Edges: ${formatInteger(s.importEdgesCount)} | Unresolved Imports: ${formatInteger(s.unresolvedImportsCount)} | Dead-Module Candidates: ${formatInteger(s.deadModuleCount)}`
    );
    lines.push(
      `- **Code Complexity & Hygiene (\`STATIC\`):** Avg Complexity: ${cm.avgComplexity} | Max Complexity: ${formatInteger(cm.maxComplexity)} | Avg File Size: ${formatInteger(cm.avgFileSizeBytes)} B | Test-Mapped Sources: ${formatInteger(s.testToSourceMappedCount)} | TODO/FIXME: ${formatInteger(cm.todoCount)} (${cm.todoDensityPer1kLoc}/1k LOC)`
    );
    lines.push(
      `- **Sanitized Archive Filters:** Sensitive files blocked: ${formatInteger(s.skippedSensitiveFilesCount)} | Oversized skipped: ${formatInteger(s.skippedOversizedCount)} | Binary skipped: ${formatInteger(s.skippedBinaryCount)}`
    );

    const staticFindings = Array.isArray(staticIdx.findings) ? staticIdx.findings : [];
    if (staticFindings.length === 0) {
      lines.push("- **Static Scanner Findings (`STATIC`):** 0 secret pattern matches or dangerous AST sink hits in indexed files.");
    } else {
      lines.push("");
      lines.push("| ID | Severity | Rule | Location | Evidence |");
      lines.push("|---|---|---|---|---|");
      for (const f of staticFindings.slice(0, 30)) {
        if (!isPlainObject(f)) continue;
        const loc = `${f.filePath || "unknown"}:${f.startLine ?? "?"}`;
        lines.push(
          `| ${escapeMarkdownTableCell(f.id)} | ${escapeMarkdownTableCell(f.severity)} | ${escapeMarkdownTableCell(f.ruleId)} | ${escapeMarkdownTableCell(loc)} | ${escapeMarkdownTableCell(f.title)} |`
        );
      }
      if (staticFindings.length > 30) {
        lines.push("");
        lines.push(`*Omitted ${staticFindings.length - 30} additional static scanner findings for brevity.*`);
      }
    }

    if (isPlainObject(triageByEvidenceId)) {
      const triagedEntries = Object.entries(triageByEvidenceId)
        .filter(([, entry]) => isPlainObject(entry) && isPlainObject(entry.data))
        .map(([evId, entry]) => [evId, entry.data]);
      if (triagedEntries.length > 0) {
        lines.push("");
        lines.push("### AI Triage Assessments (`AI_HYPOTHESIS`)");
        lines.push("");
        lines.push("| Finding ID | Verdict | Confidence | Rationale Summary |");
        lines.push("|---|---|---|---|");
        for (const [evId, triageData] of triagedEntries.slice(0, 30)) {
          lines.push(
            `| ${escapeMarkdownTableCell(evId)} | ${escapeMarkdownTableCell(triageData.verdict)} | ${escapeMarkdownTableCell(triageData.confidence)} | ${escapeMarkdownTableCell(triageData.rationale)} |`
          );
        }
      }
    }
  }
  lines.push("");

  // ── Smart Suggestions & Summary ──
  lines.push("## Repository Summary & Recommendations (`HEURISTIC`)");
  lines.push("");
  if (analysis.description) {
    lines.push(`- **Description:** ${escapeMarkdownText(analysis.description)}`);
  }
  if (analysis.readmeSummary) {
    lines.push(`- **Summary:** ${escapeMarkdownText(analysis.readmeSummary)}`);
  }
  if (analysis.homepage) {
    const safeHomepage = formatMarkdownLink(analysis.homepage, analysis.homepage);
    lines.push(`- **Homepage:** ${safeHomepage || escapeMarkdownText(analysis.homepage)}`);
  }
  if (Array.isArray(analysis.topics) && analysis.topics.length > 0) {
    lines.push(
      `- **Topics:** ${analysis.topics.slice(0, 12).map((t) => escapeMarkdownCodeSpan(t)).join(", ")}`
    );
  }

  if (Array.isArray(arch.strengths) && arch.strengths.length > 0) {
    lines.push("");
    lines.push("### Observed Strengths (`HEURISTIC`)");
    for (const s of arch.strengths) {
      lines.push(`- ${escapeMarkdownText(s)}`);
    }
  }

  if (Array.isArray(arch.concerns) && arch.concerns.length > 0) {
    lines.push("");
    lines.push("### Observed Concerns (`HEURISTIC`)");
    for (const c of arch.concerns) {
      lines.push(`- ${escapeMarkdownText(c)}`);
    }
  }

  if (Array.isArray(analysis.smartSuggestions) && analysis.smartSuggestions.length > 0) {
    lines.push("");
    lines.push("### Prioritized Recommendations (`HEURISTIC`)");
    for (const sug of analysis.smartSuggestions) {
      if (!isPlainObject(sug)) continue;
      lines.push(
        `- **[${escapeMarkdownText(sug.priority || "INFO")}] ${escapeMarkdownText(sug.title)}:** ${escapeMarkdownText(sug.description)}`
      );
    }
  }

  // ── Evidence Legend ──
  lines.push("");
  lines.push("## Evidence Levels Legend");
  lines.push("");
  lines.push("- **`VERIFIED`**: Directly observed from an authoritative API response or exact lockfile match.");
  lines.push("- **`sampled`**: Measured over a bounded API sample (e.g., oldest 50 open non-PR issues, latest 50 closed PRs, or latest 100 commits); not exhaustive across full repository history.");
  lines.push("- **`HEURISTIC`**: Deterministic filename/directory or weight-based inference; caveats apply cleanly when the Git tree is truncated.");
  lines.push("- **`not_measured` / `not_scanned` / `unavailable` / `partial`**: Signal absent, incomplete, or unsupported without backend AST analysis — never substituted with `0`.");
  lines.push("- **`AI_HYPOTHESIS`**: Advisory AI explanation, Q&A, or finding triage derived from retrieved context — never overrides `VERIFIED` or `STATIC` rules.");
  lines.push("");

  return lines.join("\n");
}
