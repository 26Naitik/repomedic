/**
 * RepoMedic M1.6 — Pure Local History Snapshot Extraction & Comparison
 * Zero IndexedDB or network I/O; strips sensitive raw data and guards against
 * misleading comparisons across incomplete OSV scans or mismatched scoring versions.
 */

export const HISTORY_SCHEMA_VERSION = 1;
export const MAX_SNAPSHOTS_PER_REPO = 20;
export const MAX_TOTAL_SNAPSHOTS = 100;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function sanitizeHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export function normalizeRepoKey(repoNameOrOwner, maybeRepo) {
  if (typeof maybeRepo === "string" && maybeRepo.trim()) {
    const owner = typeof repoNameOrOwner === "string" ? repoNameOrOwner.trim() : "";
    const repo = maybeRepo.trim();
    return owner && repo ? `${owner.toLowerCase()}/${repo.toLowerCase()}` : null;
  }
  if (typeof repoNameOrOwner !== "string") return null;
  const parts = repoNameOrOwner.trim().split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  return `${parts[0].toLowerCase()}/${parts[1].toLowerCase()}`;
}

export function createScanId(repoName, fetchedAtMs, generation = 0) {
  const repoKey = normalizeRepoKey(repoName) || "unknown/repo";
  const ts =
    typeof fetchedAtMs === "number" && Number.isFinite(fetchedAtMs) && fetchedAtMs >= 0
      ? Math.floor(fetchedAtMs)
      : Date.now();
  const gen = Number.isInteger(generation) && generation >= 0 ? generation : 0;
  return `${repoKey}@${ts}#${gen}`;
}

export function isValidHistorySnapshot(record) {
  if (!isPlainObject(record)) return false;
  if (record.isPrivate === true) return false;
  if (record.schemaVersion !== HISTORY_SCHEMA_VERSION) return false;
  if (typeof record.id !== "string" || !record.id.trim()) return false;
  if (typeof record.repoKey !== "string" || !normalizeRepoKey(record.repoKey)) return false;
  if (typeof record.repoName !== "string" || !record.repoName.trim()) return false;
  if (typeof record.analyzedAtMs !== "number" || !Number.isFinite(record.analyzedAtMs) || record.analyzedAtMs < 0) {
    return false;
  }
  return true;
}

export function normalizeLoadedSnapshot(record, { activeScanId = null } = {}) {
  if (!isValidHistorySnapshot(record)) return null;

  const isActiveSession = Boolean(activeScanId && record.id === activeScanId);
  const vs = isPlainObject(record.vulnerabilityScan) ? { ...record.vulnerabilityScan } : { status: "not_scanned" };
  const sc = isPlainObject(record.scorecard) ? { ...record.scorecard } : { status: "not_requested" };
  const ms = isPlainObject(record.maintenanceSummary)
    ? { ...record.maintenanceSummary }
    : { detailsStatus: "not_requested" };

  if (!isActiveSession) {
    if (vs.status === "scanning") {
      vs.status = "interrupted";
      vs.reason = "interrupted_before_completion";
    }
    if (sc.status === "loading") {
      sc.status = "interrupted";
      sc.reason = "interrupted_before_completion";
    }
    if (ms.detailsStatus === "loading") {
      ms.detailsStatus = "interrupted";
    }
  }

  return {
    ...record,
    vulnerabilityScan: vs,
    scorecard: sc,
    maintenanceSummary: ms,
    vulnerabilities: Array.isArray(record.vulnerabilities) ? record.vulnerabilities : [],
  };
}

/**
 * Extract a compact, non-sensitive serializable history snapshot from a buildAnalysis() output.
 * Returns null if repository is private or lacks valid identity/scanId.
 */
export function extractHistorySnapshot(
  analysis,
  { scanId, isPrivate = false, analyzedAtMs } = {}
) {
  if (isPrivate === true || analysis?.isPrivate === true) return null;
  if (!isPlainObject(analysis)) return null;
  if (typeof scanId !== "string" || !scanId.trim()) return null;

  const repoKey = normalizeRepoKey(analysis.repoName);
  if (!repoKey) return null;

  const parsedAt = typeof analysis.analyzedAt === "string" ? Date.parse(analysis.analyzedAt) : NaN;
  const ts =
    typeof analyzedAtMs === "number" && Number.isFinite(analyzedAtMs) && analyzedAtMs >= 0
      ? Math.floor(analyzedAtMs)
      : Number.isFinite(parsedAt) && parsedAt >= 0
        ? Math.floor(parsedAt)
        : Date.now();

  const scoreDetails = isPlainObject(analysis.scoreDetails) ? analysis.scoreDetails : {};
  const scoreStatus = isPlainObject(analysis.scoreStatus) ? analysis.scoreStatus : {};
  const vs = isPlainObject(analysis.vulnerabilityScan) ? analysis.vulnerabilityScan : {};
  const sc = isPlainObject(analysis.scorecard) ? analysis.scorecard : {};
  const mm = isPlainObject(analysis.maintenanceMetrics) ? analysis.maintenanceMetrics : {};

  const compactVulns = Array.isArray(analysis.vulnerabilities)
    ? analysis.vulnerabilities
        .filter((v) => isPlainObject(v) && typeof v.id === "string" && v.id.trim())
        .map((v) => ({
          id: v.id.trim(),
          ecosystem: typeof v.ecosystem === "string" ? v.ecosystem : null,
          package: typeof v.package === "string" ? v.package : null,
          version: typeof v.version === "string" ? v.version : null,
          severity: typeof v.severity === "string" ? v.severity : "UNKNOWN",
          isDirect: v.isDirect === true,
          fixedVersions: Array.isArray(v.fixedVersions)
            ? v.fixedVersions.filter((fv) => typeof fv === "string").slice(0, 10)
            : [],
        }))
    : [];

  const lifetimeBf = mm.contributorConcentration?.lifetime;
  const recentBf = mm.contributorConcentration?.recentSample;
  const effectiveBf =
    lifetimeBf?.status === "available"
      ? lifetimeBf
      : recentBf?.status === "available"
        ? recentBf
        : null;

  return {
    id: scanId.trim(),
    schemaVersion: HISTORY_SCHEMA_VERSION,
    repoKey,
    repoName: String(analysis.repoName).trim(),
    repoUrl: sanitizeHttpUrl(analysis.repoUrl),
    commitSha:
      typeof analysis.lastCommitSha === "string" && analysis.lastCommitSha.trim()
        ? analysis.lastCommitSha.trim()
        : null,
    analyzedAt: new Date(ts).toISOString(),
    analyzedAtMs: ts,
    scoringVersion: typeof analysis.scoringVersion === "string" ? analysis.scoringVersion : "v2.0",
    healthScore: finiteOrNull(analysis.healthScore),
    riskScore: finiteOrNull(analysis.riskScore),
    securityScore: finiteOrNull(analysis.securityScore),
    riskLevel: typeof analysis.riskLevel === "string" ? analysis.riskLevel : null,
    scoreStatus: {
      health: scoreStatus.health || scoreDetails.health?.status || "insufficient_data",
      risk: scoreStatus.risk || scoreDetails.risk?.status || "insufficient_data",
      security: scoreStatus.security || scoreDetails.security?.status || "not_measured",
    },
    confidence: {
      health: finiteOrNull(scoreDetails.health?.confidencePct),
      risk: finiteOrNull(scoreDetails.risk?.confidencePct),
      security: finiteOrNull(scoreDetails.security?.confidencePct),
    },
    eligibility: {
      healthEligibleMax: finiteOrNull(scoreDetails.health?.eligibleMaxWeight),
      healthAvailableWeight: finiteOrNull(scoreDetails.health?.availableWeight),
      optionalRequested:
        typeof scoreDetails.health?.optionalRequested === "boolean"
          ? scoreDetails.health.optionalRequested
          : null,
    },
    vulnerabilityScan: {
      status: typeof vs.status === "string" ? vs.status : "not_scanned",
      reason: typeof vs.reason === "string" ? vs.reason : null,
      queriedPackages: finiteOrNull(vs.queriedPackages) ?? 0,
      unpinnedPackages: finiteOrNull(vs.unpinnedPackages) ?? 0,
      vulnerablePackagesCount: finiteOrNull(vs.vulnerablePackagesCount) ?? 0,
      advisoryCount: finiteOrNull(vs.advisoryCount) ?? compactVulns.length,
    },
    vulnerabilities: compactVulns,
    scorecard: {
      status: typeof sc.status === "string" ? sc.status : "not_requested",
      reason: typeof sc.reason === "string" ? sc.reason : null,
      score: finiteOrNull(sc.score),
      evaluatedChecks: finiteOrNull(sc.evaluatedChecks) ?? 0,
      inconclusiveChecks: finiteOrNull(sc.inconclusiveChecks) ?? 0,
      totalChecks: finiteOrNull(sc.totalChecks) ?? 0,
      date: typeof sc.date === "string" ? sc.date : null,
      indexedCommit: typeof sc.indexedCommit === "string" ? sc.indexedCommit : null,
    },
    maintenanceSummary: {
      detailsStatus: typeof mm.detailsStatus === "string" ? mm.detailsStatus : "not_requested",
      busFactor50: finiteOrNull(effectiveBf?.busFactor50),
      top1SharePct: finiteOrNull(effectiveBf?.top1SharePct),
      mergeRatePct: finiteOrNull(mm.pullRequestMetrics?.mergeRatePct),
      staleRatioPct: finiteOrNull(mm.staleIssueRatio?.staleRatioPct),
      isLimitedEvidence: Boolean(mm.staleIssueRatio?.isLimitedEvidence),
      releaseCount: finiteOrNull(mm.releaseCadence?.releaseCount),
      communityHealthPercentage: finiteOrNull(mm.communityProfile?.healthPercentage),
    },
    stats: {
      stars: finiteOrNull(analysis.stars),
      forks: finiteOrNull(analysis.forks),
      openIssues: finiteOrNull(analysis.openIssues),
      totalFiles: finiteOrNull(analysis.codeMetrics?.totalFiles),
      fileTreeState: typeof analysis.fileTreeState === "string" ? analysis.fileTreeState : "unavailable",
    },
  };
}

function numericDelta(olderVal, newerVal, { roundDecimal = false } = {}) {
  const a = finiteOrNull(olderVal);
  const b = finiteOrNull(newerVal);
  if (a === null || b === null) return null;
  const diff = b - a;
  return roundDecimal ? round1(diff) : Math.round(diff);
}

function isUsableOsvScan(vs) {
  if (!isPlainObject(vs)) return false;
  return (vs.status === "completed" || vs.status === "partial") && finiteOrNull(vs.queriedPackages) > 0;
}

function vulnKey(v) {
  return `${v.id}::${v.ecosystem || ""}::${v.package || ""}::${v.version || ""}`;
}

/**
 * Deterministically compare two saved history snapshots (`older` baseline -> `newer` target).
 * Never fabricates vulnerability resolutions when either snapshot lacks valid OSV coverage.
 */
export function compareSnapshots(olderRaw, newerRaw) {
  const older = normalizeLoadedSnapshot(olderRaw, { activeScanId: olderRaw?.id });
  const newer = normalizeLoadedSnapshot(newerRaw, { activeScanId: newerRaw?.id });

  if (!older || !newer) {
    return { valid: false, reason: "invalid_snapshots" };
  }

  const scoringVersionMismatch = older.scoringVersion !== newer.scoringVersion;
  const commitChanged = Boolean(
    older.commitSha && newer.commitSha && older.commitSha !== newer.commitSha
  );

  const scoreDeltas = {
    health: numericDelta(older.healthScore, newer.healthScore),
    risk: numericDelta(older.riskScore, newer.riskScore),
    security: numericDelta(older.securityScore, newer.securityScore),
    scorecard: numericDelta(
      older.scorecard?.status === "completed" || older.scorecard?.status === "partial"
        ? older.scorecard.score
        : null,
      newer.scorecard?.status === "completed" || newer.scorecard?.status === "partial"
        ? newer.scorecard.score
        : null,
      { roundDecimal: true }
    ),
    busFactor50: numericDelta(older.maintenanceSummary?.busFactor50, newer.maintenanceSummary?.busFactor50),
    staleRatioPct: numericDelta(
      older.maintenanceSummary?.staleRatioPct,
      newer.maintenanceSummary?.staleRatioPct,
      { roundDecimal: true }
    ),
    openIssues: numericDelta(older.stats?.openIssues, newer.stats?.openIssues),
  };

  const canDiffVulns = isUsableOsvScan(older.vulnerabilityScan) && isUsableOsvScan(newer.vulnerabilityScan);
  let vulnerabilityDiff;

  if (!canDiffVulns) {
    vulnerabilityDiff = {
      status: "unavailable",
      reason: "Both snapshots must have completed or partial OSV lockfile scans to compare vulnerabilities.",
      added: [],
      resolved: [],
      persisting: [],
      addedCount: null,
      resolvedCount: null,
      persistingCount: null,
    };
  } else {
    const oldMap = new Map();
    for (const v of older.vulnerabilities) {
      oldMap.set(vulnKey(v), v);
    }
    const newMap = new Map();
    for (const v of newer.vulnerabilities) {
      newMap.set(vulnKey(v), v);
    }

    const added = [];
    const persisting = [];
    const resolved = [];

    for (const [k, v] of newMap.entries()) {
      if (oldMap.has(k)) {
        persisting.push(v);
      } else {
        added.push(v);
      }
    }
    for (const [k, v] of oldMap.entries()) {
      if (!newMap.has(k)) {
        resolved.push(v);
      }
    }

    const partialWarning =
      older.vulnerabilityScan.status === "partial" || newer.vulnerabilityScan.status === "partial";

    vulnerabilityDiff = {
      status: partialWarning ? "partial" : "verified",
      reason: partialWarning
        ? "One or both scans had partial OSV coverage (e.g., unpinned dependencies or truncated files)."
        : null,
      added,
      resolved,
      persisting,
      addedCount: added.length,
      resolvedCount: resolved.length,
      persistingCount: persisting.length,
    };
  }

  return {
    valid: true,
    older,
    newer,
    scoringVersionMismatch,
    commitChanged,
    scoreDeltas,
    vulnerabilityDiff,
  };
}
