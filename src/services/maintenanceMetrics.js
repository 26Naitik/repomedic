/**
 * RepoMedic M1.3 — Deterministic Maintenance Metrics Calculators
 * Pure, side-effect-free calculations with injected `nowMs` (never invokes `Date.now()`).
 * Preserves explicit VERIFIED, sampled, PARTIAL, and UNAVAILABLE evidence distinctions.
 */

export const MAINTENANCE_REQUEST_BUDGET = 5;
export const STALE_THRESHOLD_DAYS = 90;
export const MIN_STALE_ISSUE_SAMPLE = 5;
export const STALE_SAMPLING_METHOD = "oldest_50_open_issues_updated_asc";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

/** Deterministic median over non-negative finite numbers; returns null when empty. */
export function computeMedian(values = []) {
  if (!Array.isArray(values)) return null;
  const clean = values
    .filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const mid = Math.floor(clean.length / 2);
  if (clean.length % 2 === 1) {
    return round1(clean[mid]);
  }
  return round1((clean[mid - 1] + clean[mid]) / 2);
}

function computeConcentrationFromCounts(countsMap, totalCount) {
  if (!countsMap || countsMap.size === 0 || !Number.isFinite(totalCount) || totalCount <= 0) {
    return null;
  }
  const ranked = [...countsMap.entries()]
    .filter(([, count]) => typeof count === "number" && Number.isFinite(count) && count > 0)
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0], "en");
    });

  if (ranked.length === 0) return null;

  const top1SharePct = round1((ranked[0][1] / totalCount) * 100);
  const top3Sum = ranked.slice(0, 3).reduce((sum, [, count]) => sum + count, 0);
  const top3SharePct = round1((top3Sum / totalCount) * 100);

  let running = 0;
  let busFactor50 = 0;
  const threshold = totalCount * 0.5;
  for (const [, count] of ranked) {
    running += count;
    busFactor50 += 1;
    if (running >= threshold) break;
  }

  const top = ranked.slice(0, 5).map(([label, count]) => ({
    name: label,
    count,
    sharePct: round1((count / totalCount) * 100),
  }));

  return {
    uniqueCount: ranked.length,
    top1SharePct,
    top3SharePct,
    busFactor50,
    top,
  };
}

/**
 * Compute lifetime (unpaginated <=100 contributors) and recent-commit (<=100 latest commits)
 * contributor concentration and bus factor safely without dividing by zero.
 */
export function calcContributorConcentration({
  contributorList = [],
  contributorsAvailable = false,
  contributorsPaginated = false,
  recentCommits = [],
  commitsAvailable = false,
} = {}) {
  // 1. Lifetime contributor concentration (strictly requires complete <=100 unpaginated contributor list)
  let lifetime;
  if (!contributorsAvailable || !Array.isArray(contributorList)) {
    lifetime = {
      status: "unavailable",
      reason: "contributors_unavailable",
      evidenceLevel: null,
      contributorCount: null,
      totalContributions: null,
      top1SharePct: null,
      top3SharePct: null,
      busFactor50: null,
      topContributors: [],
      formula: "Top contributor shares and min contributors reaching >=50% of total contributions (unpaginated <=100 contributors)",
    };
  } else if (contributorsPaginated) {
    lifetime = {
      status: "unavailable",
      reason: "truncated_over_100",
      evidenceLevel: null,
      contributorCount: null,
      totalContributions: null,
      top1SharePct: null,
      top3SharePct: null,
      busFactor50: null,
      topContributors: [],
      formula: "Unavailable when repository has >100 contributors (partial top-100 contributions lack full commit denominator)",
    };
  } else {
    const contribMap = new Map();
    let totalContributions = 0;
    for (const item of contributorList) {
      if (!isPlainObject(item)) continue;
      const count = item.contributions;
      if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) continue;
      const key =
        (typeof item.login === "string" && item.login.trim()) ||
        (typeof item.name === "string" && item.name.trim()) ||
        (typeof item.email === "string" && item.email.trim()) ||
        "anonymous";
      contribMap.set(key, (contribMap.get(key) || 0) + count);
      totalContributions += count;
    }

    const metrics = computeConcentrationFromCounts(contribMap, totalContributions);
    if (!metrics || totalContributions <= 0) {
      lifetime = {
        status: "unavailable",
        reason: "no_contributions",
        evidenceLevel: null,
        contributorCount: null,
        totalContributions: null,
        top1SharePct: null,
        top3SharePct: null,
        busFactor50: null,
        topContributors: [],
        formula: "Unavailable when total contributor commits are zero or invalid",
      };
    } else {
      lifetime = {
        status: "available",
        reason: null,
        evidenceLevel: "VERIFIED",
        contributorCount: metrics.uniqueCount,
        totalContributions,
        top1SharePct: metrics.top1SharePct,
        top3SharePct: metrics.top3SharePct,
        busFactor50: metrics.busFactor50,
        topContributors: metrics.top.map((t) => ({
          login: t.name,
          contributions: t.count,
          sharePct: t.sharePct,
        })),
        formula: "Top contributor shares and min contributors reaching >=50% of total contributions (unpaginated <=100 contributors)",
      };
    }
  }

  // 2. Recent commit sample (<=100 latest default-branch commits)
  let recentSample;
  if (!commitsAvailable || !Array.isArray(recentCommits)) {
    recentSample = {
      status: "unavailable",
      reason: "commits_unavailable",
      evidenceLevel: null,
      sampleSize: 0,
      uniqueAuthors: null,
      top1SharePct: null,
      top3SharePct: null,
      busFactor50: null,
      topAuthors: [],
      formula: "Author shares and busFactor50 across up to 100 latest commits on default branch",
    };
  } else {
    const authorMap = new Map();
    let sampleSize = 0;
    for (const commitEntry of recentCommits) {
      if (!isPlainObject(commitEntry)) continue;
      const authorKey =
        (typeof commitEntry.author?.login === "string" && commitEntry.author.login.trim()) ||
        (typeof commitEntry.commit?.author?.email === "string" && commitEntry.commit.author.email.trim()) ||
        (typeof commitEntry.commit?.author?.name === "string" && commitEntry.commit.author.name.trim()) ||
        null;
      if (!authorKey) continue;
      authorMap.set(authorKey, (authorMap.get(authorKey) || 0) + 1);
      sampleSize += 1;
    }

    const metrics = computeConcentrationFromCounts(authorMap, sampleSize);
    if (!metrics || sampleSize === 0) {
      recentSample = {
        status: "unavailable",
        reason: "no_commits",
        evidenceLevel: null,
        sampleSize: 0,
        uniqueAuthors: null,
        top1SharePct: null,
        top3SharePct: null,
        busFactor50: null,
        topAuthors: [],
        formula: "Author shares and busFactor50 across up to 100 latest commits on default branch",
      };
    } else {
      recentSample = {
        status: "available",
        reason: null,
        evidenceLevel: "sampled",
        sampleSize,
        uniqueAuthors: metrics.uniqueCount,
        top1SharePct: metrics.top1SharePct,
        top3SharePct: metrics.top3SharePct,
        busFactor50: metrics.busFactor50,
        topAuthors: metrics.top.map((t) => ({
          author: t.name,
          commits: t.count,
          sharePct: t.sharePct,
        })),
        formula: "Author shares and busFactor50 across up to 100 latest commits on default branch",
      };
    }
  }

  const overallStatus =
    lifetime.status === "available" || recentSample.status === "available"
      ? "available"
      : "unavailable";
  const evidenceLevel =
    lifetime.status === "available"
      ? "VERIFIED"
      : recentSample.status === "available"
        ? "sampled"
        : null;

  return {
    status: overallStatus,
    evidenceLevel,
    lifetime,
    recentSample,
  };
}

/** Calculate median issue close latency (hours) over latest sampled closed non-PR issues. */
export function calcIssueCloseLatency(endpointResult) {
  const formula = "Median of (closed_at - created_at) in hours across sampled latest <=50 closed non-PR issues";
  if (!endpointResult || endpointResult.status === "not_requested") {
    return {
      status: "not_requested",
      reason: null,
      evidenceLevel: null,
      medianHours: null,
      sampleSize: 0,
      rawItemsInspected: 0,
      prItemsExcluded: 0,
      isPartialSample: false,
      formula,
    };
  }
  if (endpointResult.status !== "available" || !Array.isArray(endpointResult.data)) {
    return {
      status: "unavailable",
      reason: endpointResult.reason || "fetch_failed",
      evidenceLevel: null,
      medianHours: null,
      sampleSize: 0,
      rawItemsInspected: 0,
      prItemsExcluded: 0,
      isPartialSample: false,
      formula,
    };
  }

  let rawItemsInspected = 0;
  let prItemsExcluded = 0;
  const durations = [];

  for (const item of endpointResult.data) {
    if (!isPlainObject(item)) continue;
    rawItemsInspected += 1;
    if (isPlainObject(item.pull_request)) {
      prItemsExcluded += 1;
      continue;
    }
    const createdMs = typeof item.created_at === "string" ? Date.parse(item.created_at) : NaN;
    const closedMs = typeof item.closed_at === "string" ? Date.parse(item.closed_at) : NaN;
    if (Number.isFinite(createdMs) && Number.isFinite(closedMs) && closedMs >= createdMs) {
      durations.push((closedMs - createdMs) / 3600000);
    }
  }

  const medianHours = computeMedian(durations);
  if (durations.length === 0) {
    return {
      status: "unavailable",
      reason: prItemsExcluded > 0 ? "all_sampled_items_were_prs" : "no_closed_issues",
      evidenceLevel: null,
      medianHours: null,
      sampleSize: 0,
      rawItemsInspected,
      prItemsExcluded,
      isPartialSample: Boolean(endpointResult.hasNext),
      formula,
    };
  }

  return {
    status: endpointResult.hasNext ? "partial" : "available",
    reason: null,
    evidenceLevel: "sampled",
    medianHours,
    sampleSize: durations.length,
    rawItemsInspected,
    prItemsExcluded,
    isPartialSample: Boolean(endpointResult.hasNext),
    formula,
  };
}

/**
 * Calculate stale issue ratio (>90 days) strictly within the oldest 50 open non-PR issues.
 * Requires explicit finite `nowMs`.
 */
export function calcStaleIssueRatio(
  endpointResult,
  nowMs,
  { openIssues = null, openIssuesAvailable = false } = {}
) {
  const formula = `(sampled open non-PR issues with (nowMs - updated_at) > ${STALE_THRESHOLD_DAYS}d) / sampled open non-PR issues * 100 (oldest <=50 by updated_at asc; sample-only, not repo-wide)`;

  if (openIssuesAvailable && openIssues === 0) {
    return {
      status: "available",
      reason: "zero_open_issues_confirmed",
      evidenceLevel: "VERIFIED",
      staleRatioPct: 0,
      staleCount: 0,
      sampleSize: 0,
      rawItemsInspected: 0,
      prItemsExcluded: 0,
      totalOpenCountIncludingPrs: 0,
      staleThresholdDays: STALE_THRESHOLD_DAYS,
      samplingMethod: STALE_SAMPLING_METHOD,
      isLimitedEvidence: false,
      isPartialSample: false,
      formula,
    };
  }

  if (!endpointResult || endpointResult.status === "not_requested") {
    return {
      status: "not_requested",
      reason: null,
      evidenceLevel: null,
      staleRatioPct: null,
      staleCount: null,
      sampleSize: 0,
      rawItemsInspected: 0,
      prItemsExcluded: 0,
      totalOpenCountIncludingPrs: openIssuesAvailable ? openIssues : null,
      staleThresholdDays: STALE_THRESHOLD_DAYS,
      samplingMethod: STALE_SAMPLING_METHOD,
      isLimitedEvidence: false,
      isPartialSample: false,
      formula,
    };
  }

  if (endpointResult.status !== "available" || !Array.isArray(endpointResult.data)) {
    return {
      status: "unavailable",
      reason: endpointResult.reason || "fetch_failed",
      evidenceLevel: null,
      staleRatioPct: null,
      staleCount: null,
      sampleSize: 0,
      rawItemsInspected: 0,
      prItemsExcluded: 0,
      totalOpenCountIncludingPrs: openIssuesAvailable ? openIssues : null,
      staleThresholdDays: STALE_THRESHOLD_DAYS,
      samplingMethod: STALE_SAMPLING_METHOD,
      isLimitedEvidence: false,
      isPartialSample: false,
      formula,
    };
  }

  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    throw new TypeError("calcStaleIssueRatio requires an explicit finite nowMs.");
  }

  let rawItemsInspected = 0;
  let prItemsExcluded = 0;
  let sampleSize = 0;
  let staleCount = 0;
  const thresholdMs = STALE_THRESHOLD_DAYS * 86400000;

  for (const item of endpointResult.data) {
    if (!isPlainObject(item)) continue;
    rawItemsInspected += 1;
    if (isPlainObject(item.pull_request)) {
      prItemsExcluded += 1;
      continue;
    }
    const updatedMs = typeof item.updated_at === "string" ? Date.parse(item.updated_at) : NaN;
    if (!Number.isFinite(updatedMs)) continue;
    sampleSize += 1;
    if (nowMs - updatedMs > thresholdMs) {
      staleCount += 1;
    }
  }

  if (sampleSize === 0) {
    return {
      status: "unavailable",
      reason: prItemsExcluded > 0 ? "all_sampled_items_were_prs" : "no_open_issues",
      evidenceLevel: null,
      staleRatioPct: null,
      staleCount: null,
      sampleSize: 0,
      rawItemsInspected,
      prItemsExcluded,
      totalOpenCountIncludingPrs: openIssuesAvailable ? openIssues : null,
      staleThresholdDays: STALE_THRESHOLD_DAYS,
      samplingMethod: STALE_SAMPLING_METHOD,
      isLimitedEvidence: false,
      isPartialSample: Boolean(endpointResult.hasNext),
      formula,
    };
  }

  const staleRatioPct = round1((staleCount / sampleSize) * 100);
  const isLimitedEvidence =
    sampleSize < MIN_STALE_ISSUE_SAMPLE || (rawItemsInspected >= 20 && sampleSize < 10);
  const isPartialSample = Boolean(
    endpointResult.hasNext || (openIssuesAvailable && openIssues > rawItemsInspected)
  );

  return {
    status: isLimitedEvidence || isPartialSample ? "partial" : "available",
    reason: isLimitedEvidence ? "limited_non_pr_sample" : null,
    evidenceLevel: "sampled",
    staleRatioPct,
    staleCount,
    sampleSize,
    rawItemsInspected,
    prItemsExcluded,
    totalOpenCountIncludingPrs: openIssuesAvailable ? openIssues : null,
    staleThresholdDays: STALE_THRESHOLD_DAYS,
    samplingMethod: STALE_SAMPLING_METHOD,
    isLimitedEvidence,
    isPartialSample,
    formula,
  };
}

/**
 * Calculate PR merge rate and median merge latency.
 * Denominator = valid closed PRs with valid `created_at` and (`merged_at === null` or valid `merged_at >= created_at`).
 * Invalid non-null `merged_at` timestamps are excluded from both numerator and denominator and disclosed.
 */
export function calcPullRequestMetrics(endpointResult) {
  const formula =
    "mergeRatePct = mergedCount / (mergedCount + closedUnmergedCount) * 100; medianMergeLatencyHours = median((merged_at - created_at)/3600000) across latest <=50 closed PRs";

  if (!endpointResult || endpointResult.status === "not_requested") {
    return {
      status: "not_requested",
      reason: null,
      evidenceLevel: null,
      mergeRatePct: null,
      medianMergeLatencyHours: null,
      mergedCount: 0,
      closedUnmergedCount: 0,
      excludedCount: 0,
      excludedReasons: { invalidCreatedAt: 0, invalidMergedAt: 0 },
      sampleSize: 0,
      isPartialSample: false,
      formula,
    };
  }

  if (endpointResult.status !== "available" || !Array.isArray(endpointResult.data)) {
    return {
      status: "unavailable",
      reason: endpointResult.reason || "fetch_failed",
      evidenceLevel: null,
      mergeRatePct: null,
      medianMergeLatencyHours: null,
      mergedCount: 0,
      closedUnmergedCount: 0,
      excludedCount: 0,
      excludedReasons: { invalidCreatedAt: 0, invalidMergedAt: 0 },
      sampleSize: 0,
      isPartialSample: false,
      formula,
    };
  }

  let mergedCount = 0;
  let closedUnmergedCount = 0;
  const excludedReasons = { invalidCreatedAt: 0, invalidMergedAt: 0 };
  const mergedDurations = [];

  for (const pr of endpointResult.data) {
    if (!isPlainObject(pr)) continue;
    const createdMs = typeof pr.created_at === "string" ? Date.parse(pr.created_at) : NaN;
    if (!Number.isFinite(createdMs)) {
      excludedReasons.invalidCreatedAt += 1;
      continue;
    }

    if (pr.merged_at === null) {
      closedUnmergedCount += 1;
      continue;
    }

    const mergedMs = typeof pr.merged_at === "string" ? Date.parse(pr.merged_at) : NaN;
    if (!Number.isFinite(mergedMs) || mergedMs < createdMs) {
      excludedReasons.invalidMergedAt += 1;
      continue;
    }

    mergedCount += 1;
    mergedDurations.push((mergedMs - createdMs) / 3600000);
  }

  const excludedCount = excludedReasons.invalidCreatedAt + excludedReasons.invalidMergedAt;
  const sampleSize = mergedCount + closedUnmergedCount;

  if (sampleSize === 0) {
    return {
      status: "unavailable",
      reason: excludedCount > 0 ? "all_pr_records_invalid" : "no_closed_prs",
      evidenceLevel: null,
      mergeRatePct: null,
      medianMergeLatencyHours: null,
      mergedCount: 0,
      closedUnmergedCount: 0,
      excludedCount,
      excludedReasons,
      sampleSize: 0,
      isPartialSample: Boolean(endpointResult.hasNext),
      formula,
    };
  }

  return {
    status: endpointResult.hasNext ? "partial" : "available",
    reason: null,
    evidenceLevel: "sampled",
    mergeRatePct: round1((mergedCount / sampleSize) * 100),
    medianMergeLatencyHours: computeMedian(mergedDurations),
    mergedCount,
    closedUnmergedCount,
    excludedCount,
    excludedReasons,
    sampleSize,
    isPartialSample: Boolean(endpointResult.hasNext),
    formula,
  };
}

/**
 * Calculate release cadence over latest <=20 non-draft releases.
 * Requires explicit finite `nowMs`.
 */
export function calcReleaseCadence(endpointResult, nowMs) {
  const formula =
    "Median interval in days between consecutive non-draft releases sorted by (published_at || created_at) desc across latest <=20 releases";

  if (!endpointResult || endpointResult.status === "not_requested") {
    return {
      status: "not_requested",
      reason: null,
      evidenceLevel: null,
      releaseCount: null,
      latestReleaseTag: null,
      latestReleaseAt: null,
      daysSinceLastRelease: null,
      medianCadenceDays: null,
      includesPrereleases: false,
      isPartialSample: false,
      formula,
    };
  }

  if (endpointResult.status !== "available" || !Array.isArray(endpointResult.data)) {
    return {
      status: "unavailable",
      reason: endpointResult.reason || "fetch_failed",
      evidenceLevel: null,
      releaseCount: null,
      latestReleaseTag: null,
      latestReleaseAt: null,
      daysSinceLastRelease: null,
      medianCadenceDays: null,
      includesPrereleases: false,
      isPartialSample: false,
      formula,
    };
  }

  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    throw new TypeError("calcReleaseCadence requires an explicit finite nowMs.");
  }

  const validReleases = [];
  let includesPrereleases = false;
  for (const rel of endpointResult.data) {
    if (!isPlainObject(rel) || rel.draft === true) continue;
    const rawIso =
      (typeof rel.published_at === "string" && rel.published_at.trim()) ||
      (typeof rel.created_at === "string" && rel.created_at.trim()) ||
      null;
    const ts = rawIso ? Date.parse(rawIso) : NaN;
    if (!Number.isFinite(ts)) continue;
    if (rel.prerelease === true) includesPrereleases = true;
    validReleases.push({
      ts,
      iso: new Date(ts).toISOString(),
      tag: typeof rel.tag_name === "string" && rel.tag_name.trim() ? rel.tag_name.trim() : rel.name || null,
    });
  }

  validReleases.sort((a, b) => b.ts - a.ts);

  if (validReleases.length === 0) {
    return {
      status: "available",
      reason: "no_releases_published",
      evidenceLevel: endpointResult.hasNext ? "sampled" : "VERIFIED",
      releaseCount: 0,
      latestReleaseTag: null,
      latestReleaseAt: null,
      daysSinceLastRelease: null,
      medianCadenceDays: null,
      includesPrereleases: false,
      isPartialSample: Boolean(endpointResult.hasNext),
      formula,
    };
  }

  const latest = validReleases[0];
  const daysSinceLastRelease = round1(Math.max(0, (nowMs - latest.ts) / 86400000));

  if (validReleases.length === 1) {
    return {
      status: "available",
      reason: "insufficient_releases_for_interval",
      evidenceLevel: endpointResult.hasNext ? "sampled" : "VERIFIED",
      releaseCount: 1,
      latestReleaseTag: latest.tag,
      latestReleaseAt: latest.iso,
      daysSinceLastRelease,
      medianCadenceDays: null,
      includesPrereleases,
      isPartialSample: Boolean(endpointResult.hasNext),
      formula,
    };
  }

  const intervalsDays = [];
  for (let i = 0; i < validReleases.length - 1; i += 1) {
    const diffDays = (validReleases[i].ts - validReleases[i + 1].ts) / 86400000;
    if (Number.isFinite(diffDays) && diffDays >= 0) {
      intervalsDays.push(diffDays);
    }
  }

  return {
    status: endpointResult.hasNext ? "partial" : "available",
    reason: null,
    evidenceLevel: "sampled",
    releaseCount: validReleases.length,
    latestReleaseTag: latest.tag,
    latestReleaseAt: latest.iso,
    daysSinceLastRelease,
    medianCadenceDays: computeMedian(intervalsDays),
    includesPrereleases,
    isPartialSample: Boolean(endpointResult.hasNext),
    formula,
  };
}

/** Normalize GitHub /community/profile payload; 404 maps strictly to unavailable (never 0%). */
export function calcCommunityProfile(endpointResult) {
  const formula = "Direct GitHub /community/profile health_percentage and community file flags";
  const emptyFiles = {
    readme: null,
    license: null,
    contributing: null,
    codeOfConduct: null,
    issueTemplate: null,
    pullRequestTemplate: null,
  };

  if (!endpointResult || endpointResult.status === "not_requested") {
    return {
      status: "not_requested",
      reason: null,
      evidenceLevel: null,
      healthPercentage: null,
      files: emptyFiles,
      formula,
    };
  }

  if (endpointResult.status !== "available" || !isPlainObject(endpointResult.data)) {
    return {
      status: "unavailable",
      reason: endpointResult.reason || "fetch_failed",
      evidenceLevel: null,
      healthPercentage: null,
      files: emptyFiles,
      formula,
    };
  }

  const d = endpointResult.data;
  const pct =
    typeof d.health_percentage === "number" &&
    Number.isFinite(d.health_percentage) &&
    d.health_percentage >= 0 &&
    d.health_percentage <= 100
      ? Math.round(d.health_percentage)
      : null;

  if (pct === null) {
    return {
      status: "unavailable",
      reason: "malformed_profile_payload",
      evidenceLevel: null,
      healthPercentage: null,
      files: emptyFiles,
      formula,
    };
  }

  const filesObj = isPlainObject(d.files) ? d.files : {};
  return {
    status: "available",
    reason: null,
    evidenceLevel: "VERIFIED",
    healthPercentage: pct,
    files: {
      readme: Boolean(filesObj.readme),
      license: Boolean(filesObj.license),
      contributing: Boolean(filesObj.contributing),
      codeOfConduct: Boolean(filesObj.code_of_conduct),
      issueTemplate: Boolean(filesObj.issue_template),
      pullRequestTemplate: Boolean(filesObj.pull_request_template),
    },
    formula,
  };
}

/**
 * Assemble complete deterministic `maintenanceMetrics` object using explicit `nowMs`.
 * Never calls `Date.now()`.
 */
export function buildMaintenanceMetrics(rawData = {}, nowMs) {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    throw new TypeError("buildMaintenanceMetrics requires an explicit finite nowMs.");
  }

  const details = isPlainObject(rawData.maintenanceDetails) ? rawData.maintenanceDetails : null;
  const detailsStatus = details?.detailsStatus || "not_requested";
  const endpoints = details?.endpoints || {};

  const contributorConcentration = calcContributorConcentration({
    contributorList: rawData.contributorList,
    contributorsAvailable: rawData.availability?.contributors === "available",
    contributorsPaginated:
      rawData.contributorCountDetail === "exact_paginated" ||
      rawData.contributorCountDetail === "paginated_unavailable" ||
      Boolean(rawData.contributorsHasNext),
    recentCommits: rawData.recentCommits,
    commitsAvailable: rawData.availability?.recentCommits === "available",
  });

  const issueFirstResponseLatency = {
    status: "unavailable",
    reason: "requires_per_item_comment_fetches",
    evidenceLevel: null,
    medianHours: null,
    sampleSize: 0,
    formula: "Unavailable without per-issue comment fetches (updated_at never substituted)",
  };

  const prFirstResponseLatency = {
    status: "unavailable",
    reason: "requires_per_item_comment_fetches",
    evidenceLevel: null,
    medianHours: null,
    sampleSize: 0,
    formula: "Unavailable without per-PR review/comment fetches (updated_at never substituted)",
  };

  const pullRequestMetrics = calcPullRequestMetrics(endpoints.closedPulls);
  const issueCloseLatency = calcIssueCloseLatency(endpoints.closedIssues);
  const staleIssueRatio = calcStaleIssueRatio(endpoints.openIssues, nowMs, {
    openIssues: rawData.openIssues,
    openIssuesAvailable: rawData.availability?.openIssues === "available",
  });
  const releaseCadence = calcReleaseCadence(endpoints.releases, nowMs);
  const communityProfile = calcCommunityProfile(endpoints.communityProfile);

  let overallStatus = "initial";
  if (detailsStatus === "loading") {
    overallStatus = "loading";
  } else if (detailsStatus === "completed" || detailsStatus === "partial" || detailsStatus === "failed") {
    const detailedStates = [
      pullRequestMetrics.status,
      issueCloseLatency.status,
      staleIssueRatio.status,
      releaseCadence.status,
      communityProfile.status,
    ];
    const hasPartialMetric = detailedStates.some((s) => s === "partial");
    overallStatus =
      detailsStatus === "failed"
        ? "unavailable"
        : detailsStatus === "partial" || hasPartialMetric
          ? "partial"
          : "completed";
  }

  return {
    status: overallStatus,
    detailsStatus,
    detailsError: details?.detailsError || null,
    budget: details?.budget ? { ...details.budget } : null,
    computedAt: new Date(nowMs).toISOString(),
    contributorConcentration,
    issueFirstResponseLatency,
    prFirstResponseLatency,
    issueCloseLatency,
    staleIssueRatio,
    pullRequestMetrics,
    releaseCadence,
    communityProfile,
  };
}
