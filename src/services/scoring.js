/**
 * RepoMedic Deterministic Scoring v1 (`v1.0`) and v2 (`v2.0`)
 * Pure, side-effect-free scoring functions with explicit signal availability.
 * Callers must inject `nowMs`; this module never invokes `Date.now()`.
 */

import { calcContributorConcentration } from "./maintenanceMetrics.js";

export const SCORING_VERSION = "v1.0";
export const SCORING_VERSION_V2 = "v2.0";
export const MIN_EVIDENCE_WEIGHT = 50;
export const MIN_SECURITY_EVIDENCE_WEIGHT = 40;
export const VELOCITY_WINDOW_WEEKS = 12;
export const VELOCITY_CONFIDENCE_WEEKS = 4;

const DESCRIPTION_PLACEHOLDER = "No description provided.";

const RECOGNIZED_SPDX_LICENSES = new Set([
  "0BSD",
  "AGPL-3.0",
  "AGPL-3.0-only",
  "AGPL-3.0-or-later",
  "Apache-2.0",
  "Artistic-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSD-3-Clause-Clear",
  "BSL-1.0",
  "CC-BY-4.0",
  "CC-BY-SA-4.0",
  "CC0-1.0",
  "EPL-1.0",
  "EPL-2.0",
  "EUPL-1.2",
  "GPL-2.0",
  "GPL-2.0-only",
  "GPL-2.0-or-later",
  "GPL-3.0",
  "GPL-3.0-only",
  "GPL-3.0-or-later",
  "ISC",
  "LGPL-2.1",
  "LGPL-2.1-only",
  "LGPL-2.1-or-later",
  "LGPL-3.0",
  "LGPL-3.0-only",
  "LGPL-3.0-or-later",
  "MIT",
  "MIT-0",
  "MPL-2.0",
  "MS-PL",
  "OFL-1.1",
  "PSF-2.0",
  "PostgreSQL",
  "Unlicense",
  "UPL-1.0",
  "WTFPL",
  "Zlib",
]);

function isNonNegFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isValidActivityEntry(entry) {
  return (
    entry !== null &&
    typeof entry === "object" &&
    typeof entry.commits === "number" &&
    Number.isFinite(entry.commits) &&
    entry.commits >= 0
  );
}

const CODE_EXT_GROUP =
  "(?:js|mjs|cjs|jsx|ts|mts|cts|tsx|py|java|kt|kts|go|rs|rb|php|cs|c|cpp|cc|cxx|swift|scala|dart|sh)";
const CODE_FILE_RE = new RegExp(`\\.${CODE_EXT_GROUP}$`, "i");
const TEST_CONFIG_RE =
  /(?:^|\/)(?:(?:jest|vitest|playwright|cypress)\.config\.[^/]+|pytest\.ini|phpunit\.xml(?:\.dist)?|karma\.conf\.js|\.nycrc(?:\.json)?)$/i;
const TEST_DIR_RE = /(?:^|\/)(?:__tests__|__specs__|tests?|specs?|e2e)\/.+/i;
const NON_TEST_ASSET_DIR_RE =
  /(?:^|\/)(?:(?:__)?(?:fixtures?|mocks?|snapshots?)(?:__)?|testdata|test-data)\//i;
const TEST_FILENAME_RE = new RegExp(
  `(?:\\.(?:test|spec)\\.${CODE_EXT_GROUP}$|(?:^|/)test_[^/]+\\.py$|_test\\.(?:go|py|rb|rs|js|mjs|cjs|jsx|ts|mts|cts|tsx)$)`,
  "i"
);
const CI_FILE_RE =
  /(?:^|\/)(?:\.github\/workflows\/[^/]+\.ya?ml|\.circleci\/config\.ya?ml|\.travis\.yml|\.gitlab-ci\.yml|azure-pipelines\.ya?ml|Jenkinsfile)$/i;
const DOCS_DIR_RE = /^docs?\//i;
const DOCKER_FILE_RE =
  /(?:^|\/)(?:dockerfile(?:\.[^/]+)?|(?:docker-)?compose(?:\.[^/]+)?\.ya?ml)$/i;

function normalizeRepoPath(rawPath) {
  return rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
}

/**
 * Shared repository hygiene detector used by both scoring.js and repoInsights.js.
 * Normalizes file paths and distinguishes test-runner configs from actual test files.
 */
export function detectRepoHygiene(fileTree = []) {
  const safeTree = Array.isArray(fileTree) ? fileTree : [];
  const paths = safeTree
    .filter((f) => f && typeof f.path === "string" && f.type !== "tree")
    .map((f) => normalizeRepoPath(f.path))
    .filter(Boolean);

  const hasTestConfig = paths.some((p) => TEST_CONFIG_RE.test(p));
  const hasTests = paths.some((p) => {
    if (TEST_CONFIG_RE.test(p)) return false;
    if (TEST_FILENAME_RE.test(p)) return true;
    return TEST_DIR_RE.test(p) && !NON_TEST_ASSET_DIR_RE.test(p) && CODE_FILE_RE.test(p);
  });

  return {
    paths,
    hasCI: paths.some((p) => CI_FILE_RE.test(p)),
    hasTests,
    hasTestConfig,
    hasDocs: paths.some((p) => DOCS_DIR_RE.test(p)),
    hasDocker: paths.some((p) => DOCKER_FILE_RE.test(p)),
  };
}

function resolveReadmeState(data, availability) {
  const explicit = availability.readme;
  if (explicit === "unavailable") {
    return { status: "unavailable", length: 0 };
  }
  if (explicit === "missing_404") {
    return { status: "missing_404", length: 0 };
  }
  if (explicit === "available") {
    if (typeof data.readmeText !== "string") {
      return { status: "unavailable", length: 0 };
    }
    return { status: "available", length: data.readmeText.trim().length };
  }

  // Conservative fallback: empty string without explicit missing_404 is ambiguous.
  if (typeof data.readmeText !== "string" || data.readmeText.trim().length === 0) {
    return { status: "unavailable", length: 0 };
  }
  return { status: "available", length: data.readmeText.trim().length };
}

function resolveDescriptionState(data, availability) {
  const explicit = availability.description;
  if (explicit === "unavailable") {
    return { status: "unavailable", text: "" };
  }
  if (explicit === "available") {
    if (data.description == null) {
      return { status: "available", text: "" };
    }
    if (typeof data.description !== "string") {
      return { status: "unavailable", text: "" };
    }
    const normalized = data.description === DESCRIPTION_PLACEHOLDER ? "" : data.description.trim();
    return { status: "available", text: normalized };
  }

  if (typeof data.description !== "string") {
    return { status: "unavailable", text: "" };
  }
  const normalized = data.description === DESCRIPTION_PLACEHOLDER ? "" : data.description.trim();
  return { status: "available", text: normalized };
}

function resolveFileTreeState(data, arch, availability) {
  const hasArchObject = arch !== null && typeof arch === "object";
  const explicit = availability.fileTree;

  if (explicit === "unavailable") return "unavailable";
  if (explicit === "empty_repo") return "empty_repo";
  if (explicit === "available") {
    if (hasArchObject) return "available";
    return Array.isArray(data.fileTree) && data.fileTree.length > 0 ? "available" : "unavailable";
  }

  if (hasArchObject && (!Array.isArray(data.fileTree) || data.fileTree.length > 0)) {
    return "available";
  }
  if (!Array.isArray(data.fileTree)) return "unavailable";
  if (data.fileTree.length > 0) return "available";
  if (data.size === 0) return "empty_repo";
  return "unavailable";
}

function resolveVelocityState(data, availability) {
  if (availability.commitActivity === "unavailable") {
    return { status: "unavailable", entries: [] };
  }
  if (!Array.isArray(data.weeklyActivity)) {
    return { status: "unavailable", entries: [] };
  }
  if (data.weeklyActivity.length === 0) {
    if (availability.commitActivity === "available") {
      return { status: "available", entries: [], totalWeeksProvided: 0 };
    }
    return { status: "unavailable", entries: [] };
  }
  const validEntries = data.weeklyActivity.filter(isValidActivityEntry);
  if (validEntries.length !== data.weeklyActivity.length) {
    return { status: "unavailable", entries: [], malformed: true };
  }
  return {
    status: "available",
    entries: validEntries.slice(-VELOCITY_WINDOW_WEEKS),
    totalWeeksProvided: validEntries.length,
  };
}

function resolveLicenseState(data, availability) {
  if (availability.license === "unavailable") {
    return { status: "unavailable" };
  }
  if (data.license === null) {
    return availability.license === "available"
      ? { status: "measured", points: 25, reason: "No open-source license detected" }
      : { status: "unavailable" };
  }
  if (typeof data.license !== "string") {
    return { status: "unavailable" };
  }

  const trimmed = data.license.trim();
  if (trimmed.length === 0) {
    return availability.license === "available"
      ? { status: "measured", points: 25, reason: "No open-source license detected" }
      : { status: "unavailable" };
  }

  const lower = trimmed.toLowerCase();
  if (lower === "none") {
    return { status: "measured", points: 25, reason: "No open-source license detected" };
  }
  if (RECOGNIZED_SPDX_LICENSES.has(trimmed)) {
    return { status: "measured", points: 0, reason: `Recognized SPDX license (${trimmed})` };
  }
  if (lower === "noassertion") {
    return { status: "measured", points: 12, reason: "Custom or non-standard license (NOASSERTION)" };
  }
  if (/^[A-Za-z0-9][A-Za-z0-9 .+-]*$/.test(trimmed)) {
    return { status: "measured", points: 12, reason: `Unrecognized or non-SPDX license (${trimmed})` };
  }
  return { status: "unavailable" };
}

function factorEntry(key, label, status, earned, max, reason) {
  return { key, label, status, earned, max, reason };
}

function finalizeResult({ earnedPoints, availableWeight, maxWeight, missingSignals, factors, emptyReason }) {
  if (emptyReason) {
    return {
      score: null,
      status: "insufficient_data",
      earnedPoints,
      availableWeight,
      maxWeight,
      missingSignals,
      factors,
      reason: emptyReason,
    };
  }

  if (availableWeight < MIN_EVIDENCE_WEIGHT) {
    return {
      score: null,
      status: "insufficient_data",
      earnedPoints,
      availableWeight,
      maxWeight,
      missingSignals,
      factors,
      reason: `Available evidence weight (${availableWeight}/${maxWeight}) is below minimum threshold (${MIN_EVIDENCE_WEIGHT}).`,
    };
  }

  const normalized = Math.max(0, Math.min(100, Math.round((earnedPoints / availableWeight) * 100)));
  return {
    score: normalized,
    status: missingSignals.length > 0 ? "partial" : "measured",
    earnedPoints,
    availableWeight,
    maxWeight,
    missingSignals,
    factors,
  };
}

/**
 * Compute deterministic Overall Health Score (0-100, higher = healthier).
 * Uses only positive documentation, engineering hygiene, commit velocity, and clarity signals.
 */
export function scoreHealth(data = {}, arch = null) {
  const safeData = data && typeof data === "object" ? data : {};
  const availability =
    safeData.availability && typeof safeData.availability === "object" ? safeData.availability : {};

  const factors = [];
  const missingSignals = [];
  let earnedPoints = 0;
  let availableWeight = 0;

  // 1. Documentation (30 pts: README 22 + Description 8)
  const readmeState = resolveReadmeState(safeData, availability);
  if (readmeState.status === "unavailable") {
    missingSignals.push("readme");
    factors.push(factorEntry("readme", "README Documentation", "unavailable", null, 22, "README content unavailable"));
  } else {
    let pts = 0;
    let reason = "No README found (HTTP 404)";
    if (readmeState.length >= 1500) {
      pts = 22;
      reason = `Comprehensive README (${readmeState.length} chars)`;
    } else if (readmeState.length >= 500) {
      pts = 16;
      reason = `Detailed README (${readmeState.length} chars)`;
    } else if (readmeState.length >= 150) {
      pts = 10;
      reason = `Brief README (${readmeState.length} chars)`;
    } else if (readmeState.length > 0) {
      pts = 4;
      reason = `Minimal README (${readmeState.length} chars)`;
    } else if (readmeState.status === "available") {
      reason = "Empty README file";
    }
    earnedPoints += pts;
    availableWeight += 22;
    factors.push(factorEntry("readme", "README Documentation", "measured", pts, 22, reason));
  }

  const descState = resolveDescriptionState(safeData, availability);
  if (descState.status === "unavailable") {
    missingSignals.push("description");
    factors.push(factorEntry("description", "Repository Description", "unavailable", null, 8, "Description unavailable"));
  } else {
    const len = descState.text.length;
    const pts = len >= 25 ? 8 : len >= 10 ? 4 : 0;
    const reason = len > 0 ? `Description provided (${len} chars)` : "No description provided";
    earnedPoints += pts;
    availableWeight += 8;
    factors.push(factorEntry("description", "Repository Description", "measured", pts, 8, reason));
  }

  // 2. Engineering Hygiene (40 pts from file tree)
  const treeState = resolveFileTreeState(safeData, arch, availability);
  let emptyReason = null;

  if (treeState === "empty_repo") {
    missingSignals.push("file_tree");
    factors.push(factorEntry("engineering_hygiene", "Engineering Hygiene", "unavailable", null, 40, "Empty repository has no files"));
    emptyReason = "Empty repository has no codebase to evaluate.";
  } else if (treeState === "unavailable") {
    missingSignals.push("file_tree");
    factors.push(factorEntry("engineering_hygiene", "Engineering Hygiene", "unavailable", null, 40, "File tree unavailable"));
  } else {
    const resolvedArch =
      arch && typeof arch === "object"
        ? arch
        : detectRepoHygiene(safeData.fileTree);

    const ciPts     = resolvedArch.hasCI ? 15 : 0;
    const testPts   = resolvedArch.hasTests ? 15 : 0;
    const docsPts   = resolvedArch.hasDocs ? 5 : 0;
    const dockerPts = resolvedArch.hasDocker ? 5 : 0;
    const hyPts     = ciPts + testPts + docsPts + dockerPts;

    const detected = [];
    if (resolvedArch.hasCI) detected.push("CI/CD");
    if (resolvedArch.hasTests) detected.push("Tests");
    if (resolvedArch.hasDocs) detected.push("Docs dir");
    if (resolvedArch.hasDocker) detected.push("Docker");

    const notes = [];
    if (!resolvedArch.hasTests && resolvedArch.hasTestConfig) {
      notes.push("test config only, no test files found");
    }
    if (safeData.fileTreeTruncated === true || safeData.fileTreeState === "truncated") {
      notes.push("file tree truncated by GitHub");
    }

    const baseReason =
      detected.length > 0
        ? `Detected: ${detected.join(", ")}`
        : "No CI/CD, tests, docs/, or Docker detected";
    const fullReason = notes.length > 0 ? `${baseReason} (${notes.join("; ")})` : baseReason;

    earnedPoints += hyPts;
    availableWeight += 40;
    factors.push(
      factorEntry(
        "engineering_hygiene",
        "Engineering Hygiene",
        "measured",
        hyPts,
        40,
        fullReason
      )
    );
  }

  // 3. Commit Velocity (20 pts, fixed 12-week window + 4-week confidence cap)
  const velState = resolveVelocityState(safeData, availability);
  if (velState.status === "unavailable") {
    missingSignals.push("commit_activity");
    factors.push(
      factorEntry(
        "commit_velocity",
        "Commit Velocity",
        "unavailable",
        null,
        20,
        velState.malformed ? "Commit activity payload contained malformed entries" : "Commit activity unavailable (HTTP 202 or empty)"
      )
    );
  } else {
    const activeWeeks = velState.entries.filter((w) => w.commits > 0).length;
    const totalCommits = velState.entries.reduce((sum, w) => sum + w.commits, 0);
    const consistency = Math.round((Math.min(activeWeeks, VELOCITY_WINDOW_WEEKS) / VELOCITY_WINDOW_WEEKS) * 14);
    const rawVolume = totalCommits >= 24 ? 6 : totalCommits >= 6 ? 3 : totalCommits > 0 ? 1 : 0;
    const confidence = Math.min(1, activeWeeks / VELOCITY_CONFIDENCE_WEEKS);
    const volume = Math.round(rawVolume * confidence);
    const velPts = consistency + volume;

    const reason =
      activeWeeks === 0
        ? "0 active weeks in last 12 weeks"
        : activeWeeks < VELOCITY_CONFIDENCE_WEEKS
          ? `${activeWeeks}/${VELOCITY_WINDOW_WEEKS} active weeks (${totalCommits} commits; activity confidence capped for < 4 active weeks)`
          : `${activeWeeks}/${VELOCITY_WINDOW_WEEKS} active weeks (${totalCommits} commits)`;

    earnedPoints += velPts;
    availableWeight += 20;
    factors.push(factorEntry("commit_velocity", "Commit Velocity", "measured", velPts, 20, reason));
  }

  // 4. Project Clarity (10 pts: Topics 6 + Homepage 4)
  const topicsValid =
    availability.topics !== "unavailable" &&
    Array.isArray(safeData.topics) &&
    safeData.topics.every((t) => typeof t === "string" && t.trim().length > 0);

  if (!topicsValid) {
    missingSignals.push("topics");
    factors.push(factorEntry("topics", "Repository Topics", "unavailable", null, 6, "Topics unavailable or malformed"));
  } else {
    const count = safeData.topics.length;
    const pts = count >= 4 ? 6 : count >= 1 ? 3 : 0;
    earnedPoints += pts;
    availableWeight += 6;
    factors.push(factorEntry("topics", "Repository Topics", "measured", pts, 6, `${count} topic(s)`));
  }

  const homepageValidType = safeData.homepage === null || typeof safeData.homepage === "string";
  const homepageUnavailable =
    availability.homepage === "unavailable" ||
    (availability.homepage !== "available" && safeData.homepage === undefined) ||
    !homepageValidType;

  if (homepageUnavailable) {
    missingSignals.push("homepage");
    factors.push(factorEntry("homepage", "Project Homepage", "unavailable", null, 4, "Homepage field unavailable or malformed"));
  } else {
    const hasHomepage = typeof safeData.homepage === "string" && safeData.homepage.trim().length > 0;
    const pts = hasHomepage ? 4 : 0;
    earnedPoints += pts;
    availableWeight += 4;
    factors.push(factorEntry("homepage", "Project Homepage", "measured", pts, 4, hasHomepage ? "Homepage URL set" : "No homepage URL"));
  }

  return finalizeResult({
    earnedPoints,
    availableWeight,
    maxWeight: 100,
    missingSignals,
    factors,
    emptyReason,
  });
}

function getBaseRiskLevel(score) {
  if (score < 25) return "Low Risk";
  if (score < 55) return "Moderate Risk";
  return "High Risk";
}

/**
 * Compute deterministic Risk Score (0-100, higher = higher risk).
 * Uses staleness, legal licensing, normalized issue backlog, and structural/adoption fragility.
 */
export function scoreRisk(data = {}, options = {}) {
  const safeData = data && typeof data === "object" ? data : {};
  const availability =
    safeData.availability && typeof safeData.availability === "object" ? safeData.availability : {};
  const { nowMs } = options || {};

  const factors = [];
  const missingSignals = [];
  let riskPoints = 0;
  let availableWeight = 0;

  // 1. Staleness / Abandonment (40 pts)
  const pushedAtMs =
    typeof safeData.pushedAt === "string" && safeData.pushedAt.trim().length > 0
      ? Date.parse(safeData.pushedAt)
      : NaN;

  if (availability.pushedAt === "unavailable" || !Number.isFinite(pushedAtMs) || !Number.isFinite(nowMs)) {
    missingSignals.push("pushed_at");
    factors.push(
      factorEntry(
        "staleness",
        "Maintenance Staleness",
        "unavailable",
        null,
        40,
        !Number.isFinite(nowMs) ? "Reference timestamp (nowMs) unavailable" : "Last push timestamp unavailable"
      )
    );
  } else {
    const days = Math.max(0, (nowMs - pushedAtMs) / 86400000);
    const pts =
      days <= 30 ? 0 :
      days <= 90 ? 8 :
      days <= 180 ? 16 :
      days <= 365 ? 25 :
      days <= 730 ? 34 : 40;
    riskPoints += pts;
    availableWeight += 40;
    factors.push(factorEntry("staleness", "Maintenance Staleness", "measured", pts, 40, `Last push ${Math.round(days)} day(s) ago`));
  }

  // 2. Legal / Licensing Risk (25 pts)
  const licenseState = resolveLicenseState(safeData, availability);
  if (licenseState.status === "unavailable") {
    missingSignals.push("license");
    factors.push(factorEntry("legal", "License Clarity", "unavailable", null, 25, "License metadata unavailable or malformed"));
  } else {
    riskPoints += licenseState.points;
    availableWeight += 25;
    factors.push(factorEntry("legal", "License Clarity", "measured", licenseState.points, 25, licenseState.reason));
  }

  // 3. Issue Backlog Pressure (20 pts, requires finite openIssues >= 0 and forks >= 0)
  const openIssuesValid = availability.openIssues !== "unavailable" && isNonNegFinite(safeData.openIssues);
  const forksValid = availability.forks !== "unavailable" && isNonNegFinite(safeData.forks);
  if (!openIssuesValid || !forksValid) {
    if (!openIssuesValid) missingSignals.push("open_issues");
    if (!forksValid) missingSignals.push("forks");
    factors.push(factorEntry("issue_backlog", "Issue Backlog Pressure", "unavailable", null, 20, "Open issues or forks count unavailable"));
  } else {
    const ratio = safeData.openIssues / Math.max(safeData.forks, 10);
    const pts = ratio < 1 ? 0 : ratio < 3 ? 6 : ratio < 6 ? 13 : 20;
    riskPoints += pts;
    availableWeight += 20;
    factors.push(
      factorEntry(
        "issue_backlog",
        "Issue Backlog Pressure",
        "measured",
        pts,
        20,
        `${safeData.openIssues} open issue(s) across ${safeData.forks} fork(s) (ratio ${ratio.toFixed(2)})`
      )
    );
  }

  // 4. Structural & Adoption Fragility (15 pts: 3 independent 5-pt checks)
  if (availability.isFork === "unavailable" || typeof safeData.isFork !== "boolean") {
    missingSignals.push("is_fork");
    factors.push(factorEntry("fork_status", "Fork Status", "unavailable", null, 5, "Fork flag unavailable"));
  } else {
    const pts = safeData.isFork ? 5 : 0;
    riskPoints += pts;
    availableWeight += 5;
    factors.push(factorEntry("fork_status", "Fork Status", "measured", pts, 5, safeData.isFork ? "Repository is a fork" : "Original repository"));
  }

  if (availability.size === "unavailable" || !isNonNegFinite(safeData.size)) {
    missingSignals.push("size");
    factors.push(factorEntry("minimal_size", "Codebase Size", "unavailable", null, 5, "Repository size unavailable"));
  } else {
    const pts = safeData.size < 5 ? 5 : 0;
    riskPoints += pts;
    availableWeight += 5;
    factors.push(factorEntry("minimal_size", "Codebase Size", "measured", pts, 5, `${safeData.size} KB`));
  }

  const starsValid = availability.stars !== "unavailable" && isNonNegFinite(safeData.stars);
  if (!forksValid || !starsValid) {
    if (!starsValid) missingSignals.push("stars");
    factors.push(factorEntry("low_adoption", "Community Adoption", "unavailable", null, 5, "Stars or forks count unavailable"));
  } else {
    const pts = safeData.forks === 0 && safeData.stars < 5 ? 5 : 0;
    riskPoints += pts;
    availableWeight += 5;
    factors.push(
      factorEntry(
        "low_adoption",
        "Community Adoption",
        "measured",
        pts,
        5,
        `${safeData.stars} star(s), ${safeData.forks} fork(s)`
      )
    );
  }

  const result = finalizeResult({
    earnedPoints: riskPoints,
    availableWeight,
    maxWeight: 100,
    missingSignals,
    factors,
  });

  if (result.score === null) {
    return {
      ...result,
      baseLevel: null,
      level: "Insufficient Data",
    };
  }

  const baseLevel = getBaseRiskLevel(result.score);
  return {
    ...result,
    baseLevel,
    level: result.status === "partial" ? `${baseLevel} (Partial)` : baseLevel,
  };
}

function calcOnboardingComplexitySafe(data = {}) {
  const safeData = data && typeof data === "object" ? data : {};
  const availability =
    safeData.availability && typeof safeData.availability === "object" ? safeData.availability : {};

  const hasTechStack =
    availability.techStack !== "unavailable" && Array.isArray(safeData.techStack);
  const hasSize =
    availability.size !== "unavailable" && isNonNegFinite(safeData.size);
  const readmeState = resolveReadmeState(safeData, availability);
  const hasReadme = readmeState.status === "available" || readmeState.status === "missing_404";

  const availableCount = Number(hasTechStack) + Number(hasSize) + Number(hasReadme);
  if (availableCount < 2) {
    return null;
  }

  let complexity = 2;
  const isVerySimple =
    hasTechStack &&
    hasSize &&
    hasReadme &&
    readmeState.length >= 1000 &&
    safeData.size < 1000 &&
    safeData.techStack.length <= 2;

  if (isVerySimple) {
    complexity = 1;
  }
  if (hasTechStack && safeData.techStack.length > 6) complexity += 1;
  if (hasSize && safeData.size > 50000) complexity += 1;
  if (hasReadme && readmeState.length < 200) complexity += 1;

  return Math.min(5, Math.max(1, complexity));
}

/**
 * Compute all Scoring v1 outputs and unmeasured score statuses.
 */
export function computeScores(rawData = {}, arch = null, options = {}) {
  const health = scoreHealth(rawData, arch);
  const risk = scoreRisk(rawData, options);

  return {
    scoringVersion: SCORING_VERSION,
    health,
    risk,
    maintainability: {
      score: null,
      status: "not_measured",
      reason: "Maintainability cannot be measured reliably without static code analysis (planned in Phase 3).",
    },
    security: {
      score: null,
      status: "not_measured",
      reason: "Security cannot be scored without dependency vulnerability or secret scanning (planned in Phase 1 / Phase 3).",
    },
    performance: {
      score: null,
      status: "not_measured",
      reason: "Runtime performance cannot be measured statically from GitHub repository metadata.",
    },
    onboardingComplexity: calcOnboardingComplexitySafe(rawData),
  };
}

export const scoreHealthV1 = scoreHealth;
export const scoreRiskV1 = scoreRisk;
export const computeScoresV1 = computeScores;

// ─────────────────────────────────────────────────────────────────────────────
// RepoMedic Deterministic Scoring v2 (`v2.0`)
// Combines GitHub signals with M1.2 OSV vulnerabilities, M1.3 maintenance
// metrics (non-overlapping), and M1.4 OpenSSF Scorecard with explicit
// factor provenance and deterministic coverage-based confidence.
// ─────────────────────────────────────────────────────────────────────────────

const OSV_SEVERITY_PENALTY = {
  CRITICAL: { direct: 22, transitive: 14 },
  HIGH:     { direct: 14, transitive: 9 },
  MEDIUM:   { direct: 7,  transitive: 4 },
  LOW:      { direct: 3,  transitive: 1 },
  UNKNOWN:  { direct: 3,  transitive: 1 },
};

function v2FactorEntry(key, label, status, earned, max, reason, { source, evidenceLevel = null } = {}) {
  return {
    key,
    label,
    status,
    earned,
    max,
    reason,
    source: source || "github",
    evidenceLevel,
  };
}

function getConfidenceLabel(pct) {
  if (pct >= 80) return "High";
  if (pct >= 50) return "Moderate";
  return "Low";
}

function computeConfidence({ availableWeight, eligibleMaxWeight, deductions = [] }) {
  const denom = eligibleMaxWeight > 0 ? eligibleMaxWeight : 100;
  const basePct = Math.round((availableWeight / denom) * 100);
  let totalDeduction = 0;
  const appliedPenalties = [];
  for (const item of deductions) {
    if (item && item.points > 0) {
      totalDeduction += item.points;
      appliedPenalties.push(item.reason);
    }
  }
  const confidencePct = Math.max(0, Math.min(100, basePct - totalDeduction));
  return {
    confidencePct,
    confidenceLabel: getConfidenceLabel(confidencePct),
    confidencePenalties: appliedPenalties,
  };
}

function evaluateOsvExposure(rawData = {}) {
  const safeData = rawData && typeof rawData === "object" ? rawData : {};
  const scan = safeData.vulnerabilityScan && typeof safeData.vulnerabilityScan === "object"
    ? safeData.vulnerabilityScan
    : null;
  const scanStatus = scan?.status || "not_scanned";
  const queriedPackages = isNonNegFinite(scan?.queriedPackages) ? scan.queriedPackages : 0;
  const unpinnedPackages = isNonNegFinite(scan?.unpinnedPackages) ? scan.unpinnedPackages : 0;
  const isLoading = scanStatus === "scanning";

  if ((scanStatus !== "completed" && scanStatus !== "partial") || queriedPackages <= 0) {
    let reason = "OSV dependency vulnerability scan has not run.";
    if (isLoading) reason = "OSV vulnerability scan currently in progress.";
    else if (scanStatus === "failed") reason = scan?.message || "OSV vulnerability scan failed.";
    else if (scan?.reason === "private_repo_skipped") reason = "Lockfile ingestion skipped for private repository.";
    else if (scan?.reason === "no_lockfiles" || scanStatus === "not_scanned") {
      reason = scan?.message || "No supported lockfile exact dependencies available for OSV scan.";
    }
    return {
      available: false,
      isLoading,
      reason,
      penalty60: 0,
      advisoryCount: 0,
      unknownSeverityCount: 0,
      unpinnedPackages,
      scanStatus,
    };
  }

  const vulns = Array.isArray(safeData.vulnerabilities) ? safeData.vulnerabilities : [];
  let rawPenalty = 0;
  let criticalCount = 0;
  let highCount = 0;
  let unknownSeverityCount = 0;

  for (const v of vulns) {
    if (!v || typeof v !== "object") continue;
    const sev = typeof v.severity === "string" ? v.severity.trim().toUpperCase() : "UNKNOWN";
    const bucket = OSV_SEVERITY_PENALTY[sev] || OSV_SEVERITY_PENALTY.UNKNOWN;
    const isDirect = v.isDirect === true;
    rawPenalty += isDirect ? bucket.direct : bucket.transitive;
    if (sev === "CRITICAL") criticalCount += 1;
    else if (sev === "HIGH") highCount += 1;
    else if (!OSV_SEVERITY_PENALTY[sev] || sev === "UNKNOWN") unknownSeverityCount += 1;
  }

  const penalty60 = Math.min(60, rawPenalty);
  return {
    available: true,
    isLoading: false,
    penalty60,
    earned60: Math.max(0, 60 - penalty60),
    advisoryCount: vulns.length,
    criticalCount,
    highCount,
    unknownSeverityCount,
    unpinnedPackages,
    queriedPackages,
    isPartial: scanStatus === "partial" || unpinnedPackages > 0 || unknownSeverityCount > 0,
    scanStatus,
  };
}

function resolveScorecardMetric(rawData = {}) {
  const sc = rawData?.scorecard && typeof rawData.scorecard === "object" ? rawData.scorecard : null;
  if (!sc) {
    return { available: false, isLoading: false, reason: "OpenSSF Scorecard not requested." };
  }
  const status = sc.status || "not_requested";
  if (status === "loading") {
    return { available: false, isLoading: true, reason: "OpenSSF Scorecard lookup in progress." };
  }
  if (status !== "completed" && status !== "partial") {
    return {
      available: false,
      isLoading: false,
      reason: sc.message || "OpenSSF Scorecard not scored or unavailable.",
      status,
    };
  }

  const evaluatedChecks = isNonNegFinite(sc.evaluatedChecks) ? sc.evaluatedChecks : 0;
  const inconclusiveChecks = isNonNegFinite(sc.inconclusiveChecks) ? sc.inconclusiveChecks : 0;
  const totalChecks = isNonNegFinite(sc.totalChecks) ? sc.totalChecks : evaluatedChecks + inconclusiveChecks;

  let resolvedScore =
    typeof sc.score === "number" && Number.isFinite(sc.score) && sc.score >= 0 && sc.score <= 10
      ? sc.score
      : null;

  if (resolvedScore === null && Array.isArray(sc.checks)) {
    const validScores = sc.checks
      .filter((c) => c && c.status === "verified" && typeof c.score === "number" && Number.isFinite(c.score))
      .map((c) => c.score);
    if (validScores.length > 0) {
      resolvedScore = Math.round((validScores.reduce((a, b) => a + b, 0) / validScores.length) * 10) / 10;
    }
  }

  if (resolvedScore === null || evaluatedChecks <= 0) {
    return {
      available: false,
      isLoading: false,
      reason: "OpenSSF Scorecard has no evaluated check scores.",
      status: "unavailable",
    };
  }

  return {
    available: true,
    isLoading: false,
    score10: resolvedScore,
    evaluatedChecks,
    inconclusiveChecks,
    totalChecks,
    isPartial: status === "partial" || inconclusiveChecks > 0,
    date: sc.date || null,
  };
}

function resolveBusFactorSource(rawData = {}) {
  const cc =
    rawData?.maintenanceMetrics?.contributorConcentration ||
    calcContributorConcentration({
      contributorList: rawData?.contributorList,
      contributorsAvailable: rawData?.availability?.contributors === "available",
      contributorsPaginated:
        rawData?.contributorCountDetail === "exact_paginated" ||
        rawData?.contributorCountDetail === "paginated_unavailable" ||
        Boolean(rawData?.contributorsHasNext),
      recentCommits: rawData?.recentCommits,
      commitsAvailable: rawData?.availability?.recentCommits === "available",
    });

  const lifetime = cc?.lifetime;
  if (lifetime?.status === "available" && isNonNegFinite(lifetime.busFactor50) && lifetime.busFactor50 >= 1) {
    return {
      available: true,
      mode: "lifetime",
      evidenceLevel: "VERIFIED",
      busFactor50: lifetime.busFactor50,
      top1SharePct: isNonNegFinite(lifetime.top1SharePct) ? lifetime.top1SharePct : 100,
      contributorCount: lifetime.contributorCount,
      isSampledFallback: false,
    };
  }

  const recent = cc?.recentSample;
  if (recent?.status === "available" && isNonNegFinite(recent.busFactor50) && recent.busFactor50 >= 1) {
    return {
      available: true,
      mode: "recent_sample",
      evidenceLevel: "sampled",
      busFactor50: recent.busFactor50,
      top1SharePct: isNonNegFinite(recent.top1SharePct) ? recent.top1SharePct : 100,
      sampleSize: recent.sampleSize,
      isSampledFallback: true,
    };
  }

  return {
    available: false,
    reason: lifetime?.reason || recent?.reason || "Contributor concentration unavailable.",
  };
}

/**
 * Compute deterministic Security Score (`v2.0`, 0-100, higher = safer)
 * from M1.2 OSV exact lockfile scanning and M1.4 OpenSSF Scorecard.
 */
export function scoreSecurityV2(rawData = {}) {
  const safeData = rawData && typeof rawData === "object" ? rawData : {};
  const factors = [];
  const missingSignals = [];
  let earnedPoints = 0;
  let availableWeight = 0;
  let anyPartialFactor = false;

  const osv = evaluateOsvExposure(safeData);
  if (!osv.available) {
    missingSignals.push("osv_vulnerabilities");
    factors.push(
      v2FactorEntry(
        "osv_vulnerabilities",
        "Dependency Vulnerabilities",
        osv.isLoading ? "calculating" : "unavailable",
        null,
        60,
        osv.reason,
        { source: "osv" }
      )
    );
  } else {
    earnedPoints += osv.earned60;
    availableWeight += 60;
    if (osv.isPartial) anyPartialFactor = true;

    const parts = [];
    if (osv.advisoryCount === 0) {
      parts.push(`0 known advisories across ${osv.queriedPackages} queried packages`);
    } else {
      parts.push(
        `${osv.advisoryCount} advisor${osv.advisoryCount === 1 ? "y" : "ies"} (${osv.criticalCount} critical, ${osv.highCount} high)`
      );
    }
    if (osv.unknownSeverityCount > 0) {
      parts.push(`${osv.unknownSeverityCount} with UNKNOWN severity (uncertainty disclosed)`);
    }
    if (osv.unpinnedPackages > 0) {
      parts.push(`${osv.unpinnedPackages} unpinned entries skipped`);
    }

    factors.push(
      v2FactorEntry(
        "osv_vulnerabilities",
        "Dependency Vulnerabilities",
        osv.isPartial ? "partial" : "measured",
        osv.earned60,
        60,
        parts.join("; "),
        { source: "osv", evidenceLevel: "VERIFIED" }
      )
    );
  }

  const sc = resolveScorecardMetric(safeData);
  if (!sc.available) {
    missingSignals.push("openssf_scorecard");
    factors.push(
      v2FactorEntry(
        "openssf_scorecard",
        "OpenSSF Scorecard",
        sc.isLoading ? "calculating" : "unavailable",
        null,
        40,
        sc.reason,
        { source: "scorecard" }
      )
    );
  } else {
    const earned40 = Math.round((sc.score10 / 10) * 40);
    earnedPoints += earned40;
    availableWeight += 40;
    if (sc.isPartial) anyPartialFactor = true;

    const scReason = sc.inconclusiveChecks > 0
      ? `Score ${sc.score10}/10 (${sc.evaluatedChecks} evaluated, ${sc.inconclusiveChecks} inconclusive -1 excluded)`
      : `Score ${sc.score10}/10 (${sc.evaluatedChecks} checks VERIFIED)`;

    factors.push(
      v2FactorEntry(
        "openssf_scorecard",
        "OpenSSF Scorecard",
        sc.isPartial ? "partial" : "measured",
        earned40,
        40,
        scReason,
        { source: "scorecard", evidenceLevel: "VERIFIED" }
      )
    );
  }

  const isUpdating = osv.isLoading || sc.isLoading;
  const score =
    availableWeight >= MIN_SECURITY_EVIDENCE_WEIGHT
      ? Math.max(0, Math.min(100, Math.round((earnedPoints / availableWeight) * 100)))
      : null;

  const inconclusiveRatio =
    sc.available && sc.totalChecks > 0 ? sc.inconclusiveChecks / sc.totalChecks : 0;

  const confidence = computeConfidence({
    availableWeight,
    eligibleMaxWeight: 100,
    deductions: [
      osv.available && (osv.scanStatus === "partial" || osv.unpinnedPackages > 0)
        ? { points: 15, reason: "Partial OSV lockfile/dependency coverage" }
        : null,
      osv.available && osv.unknownSeverityCount > 0
        ? { points: 10, reason: `${osv.unknownSeverityCount} OSV finding(s) have UNKNOWN severity` }
        : null,
      sc.available && inconclusiveRatio > 0.25
        ? { points: 10, reason: "High ratio of inconclusive (-1) Scorecard checks" }
        : null,
    ],
  });

  let status;
  let reason = null;
  if (score !== null) {
    status = missingSignals.length > 0 || anyPartialFactor ? "partial" : "measured";
  } else if (isUpdating) {
    status = "not_measured";
    reason = "Calculating… waiting for OSV vulnerability scan and OpenSSF Scorecard.";
  } else {
    status = "not_measured";
    reason = "No verified lockfile OSV scan or OpenSSF Scorecard score available.";
  }

  return {
    score,
    status,
    isUpdating,
    earnedPoints,
    availableWeight,
    eligibleMaxWeight: 100,
    maxWeight: 100,
    ...confidence,
    unknownSeverityCount: osv.available ? osv.unknownSeverityCount : 0,
    missingSignals,
    factors,
    ...(reason ? { reason } : {}),
  };
}

/**
 * Compute deterministic Health Score (`v2.0`, 0-100, higher = healthier).
 * Excludes optional M1.3 metrics from `eligibleMaxWeight` until requested;
 * uses only the 4 non-overlapping community profile signals.
 */
export function scoreHealthV2(data = {}, arch = null) {
  const safeData = data && typeof data === "object" ? data : {};
  const availability =
    safeData.availability && typeof safeData.availability === "object" ? safeData.availability : {};

  const factors = [];
  const missingSignals = [];
  let earnedPoints = 0;
  let availableWeight = 0;
  let anyPartialFactor = false;

  // 1. README (14)
  const readmeState = resolveReadmeState(safeData, availability);
  if (readmeState.status === "unavailable") {
    missingSignals.push("readme");
    factors.push(v2FactorEntry("readme", "README Documentation", "unavailable", null, 14, "README content unavailable", { source: "github" }));
  } else {
    let pts = 0;
    let reason = "No README found (HTTP 404)";
    if (readmeState.length >= 1500) {
      pts = 14;
      reason = `Comprehensive README (${readmeState.length} chars)`;
    } else if (readmeState.length >= 500) {
      pts = 10;
      reason = `Detailed README (${readmeState.length} chars)`;
    } else if (readmeState.length >= 150) {
      pts = 6;
      reason = `Brief README (${readmeState.length} chars)`;
    } else if (readmeState.length > 0) {
      pts = 3;
      reason = `Minimal README (${readmeState.length} chars)`;
    } else if (readmeState.status === "available") {
      reason = "Empty README file";
    }
    earnedPoints += pts;
    availableWeight += 14;
    factors.push(v2FactorEntry("readme", "README Documentation", "measured", pts, 14, reason, { source: "github", evidenceLevel: "VERIFIED" }));
  }

  // 2. Description (6)
  const descState = resolveDescriptionState(safeData, availability);
  if (descState.status === "unavailable") {
    missingSignals.push("description");
    factors.push(v2FactorEntry("description", "Repository Description", "unavailable", null, 6, "Description unavailable", { source: "github" }));
  } else {
    const len = descState.text.length;
    const pts = len >= 25 ? 6 : len >= 10 ? 3 : 0;
    earnedPoints += pts;
    availableWeight += 6;
    factors.push(
      v2FactorEntry(
        "description",
        "Repository Description",
        "measured",
        pts,
        6,
        len > 0 ? `Description provided (${len} chars)` : "No description provided",
        { source: "github", evidenceLevel: "VERIFIED" }
      )
    );
  }

  // 3. Engineering Hygiene (25: CI 10, Tests 10, Docs 3, Docker 2)
  const treeState = resolveFileTreeState(safeData, arch, availability);
  const isTreeTruncated = safeData.fileTreeTruncated === true || safeData.fileTreeState === "truncated";
  let emptyReason = null;

  if (treeState === "empty_repo") {
    missingSignals.push("file_tree");
    factors.push(v2FactorEntry("engineering_hygiene", "Engineering Hygiene", "unavailable", null, 25, "Empty repository has no files", { source: "github" }));
    emptyReason = "Empty repository has no codebase to evaluate.";
  } else if (treeState === "unavailable") {
    missingSignals.push("file_tree");
    factors.push(v2FactorEntry("engineering_hygiene", "Engineering Hygiene", "unavailable", null, 25, "File tree unavailable", { source: "github" }));
  } else {
    const resolvedArch =
      arch && typeof arch === "object"
        ? arch
        : detectRepoHygiene(safeData.fileTree);

    const hyPts =
      (resolvedArch.hasCI ? 10 : 0) +
      (resolvedArch.hasTests ? 10 : 0) +
      (resolvedArch.hasDocs ? 3 : 0) +
      (resolvedArch.hasDocker ? 2 : 0);

    const detected = [];
    if (resolvedArch.hasCI) detected.push("CI/CD");
    if (resolvedArch.hasTests) detected.push("Tests");
    if (resolvedArch.hasDocs) detected.push("Docs dir");
    if (resolvedArch.hasDocker) detected.push("Docker");

    const notes = [];
    if (!resolvedArch.hasTests && resolvedArch.hasTestConfig) notes.push("test config only, no test files found");
    if (isTreeTruncated) notes.push("file tree truncated by GitHub");

    const baseReason = detected.length > 0 ? `Detected: ${detected.join(", ")}` : "No CI/CD, tests, docs/, or Docker detected";
    const fullReason = notes.length > 0 ? `${baseReason} (${notes.join("; ")})` : baseReason;

    earnedPoints += hyPts;
    availableWeight += 25;
    if (isTreeTruncated) anyPartialFactor = true;
    factors.push(
      v2FactorEntry(
        "engineering_hygiene",
        "Engineering Hygiene",
        isTreeTruncated ? "partial" : "measured",
        hyPts,
        25,
        fullReason,
        { source: "github", evidenceLevel: "HEURISTIC" }
      )
    );
  }

  // 4. Commit Velocity (15)
  const velState = resolveVelocityState(safeData, availability);
  if (velState.status === "unavailable") {
    missingSignals.push("commit_activity");
    factors.push(
      v2FactorEntry(
        "commit_velocity",
        "Commit Velocity (12w)",
        "unavailable",
        null,
        15,
        velState.malformed ? "Commit activity payload contained malformed entries" : "Commit activity unavailable (HTTP 202 or empty)",
        { source: "github" }
      )
    );
  } else {
    const activeWeeks = velState.entries.filter((w) => w.commits > 0).length;
    const totalCommits = velState.entries.reduce((sum, w) => sum + w.commits, 0);
    const consistency = Math.round((Math.min(activeWeeks, VELOCITY_WINDOW_WEEKS) / VELOCITY_WINDOW_WEEKS) * 10);
    const rawVolume = totalCommits >= 24 ? 5 : totalCommits >= 6 ? 3 : totalCommits > 0 ? 1 : 0;
    const confidenceCap = Math.min(1, activeWeeks / VELOCITY_CONFIDENCE_WEEKS);
    const velPts = consistency + Math.round(rawVolume * confidenceCap);

    earnedPoints += velPts;
    availableWeight += 15;
    factors.push(
      v2FactorEntry(
        "commit_velocity",
        "Commit Velocity (12w)",
        "measured",
        velPts,
        15,
        `${activeWeeks}/${VELOCITY_WINDOW_WEEKS} active weeks (${totalCommits} commits)`,
        { source: "github", evidenceLevel: "VERIFIED" }
      )
    );
  }

  // 5. Contributor Bus Factor (15)
  const busFactor = resolveBusFactorSource(safeData);
  if (!busFactor.available) {
    missingSignals.push("contributor_bus_factor");
    factors.push(
      v2FactorEntry("contributor_bus_factor", "Contributor Bus Factor", "unavailable", null, 15, busFactor.reason, {
        source: "maintenance",
      })
    );
  } else {
    let bfPts = 2;
    if (busFactor.busFactor50 >= 4) bfPts = 15;
    else if (busFactor.busFactor50 === 3) bfPts = 12;
    else if (busFactor.busFactor50 === 2) bfPts = 8;
    else if (busFactor.busFactor50 === 1 && busFactor.top1SharePct < 75) bfPts = 4;

    earnedPoints += bfPts;
    availableWeight += 15;
    if (busFactor.isSampledFallback) anyPartialFactor = true;

    const bfReason = busFactor.isSampledFallback
      ? `Bus factor ${busFactor.busFactor50} across latest ${busFactor.sampleSize} commits (sampled fallback; >100 contributors)`
      : `Lifetime bus factor ${busFactor.busFactor50} across ${busFactor.contributorCount} contributors (top 1: ${busFactor.top1SharePct}%)`;

    factors.push(
      v2FactorEntry(
        "contributor_bus_factor",
        "Contributor Bus Factor",
        busFactor.isSampledFallback ? "partial" : "measured",
        bfPts,
        15,
        bfReason,
        { source: "maintenance", evidenceLevel: busFactor.evidenceLevel }
      )
    );
  }

  // 6-8. On-Demand M1.3 Optional Factors (25 pts total: 10 PR Merge + 8 Stale Issues + 7 Non-Overlapping Community Docs)
  const maint = safeData.maintenanceMetrics;
  const detailsStatus = maint?.detailsStatus || "not_requested";
  const optionalRequested =
    detailsStatus === "completed" || detailsStatus === "partial" || detailsStatus === "failed";
  const eligibleMaxWeight = optionalRequested ? 100 : 75;

  let smallPrSample = false;
  let limitedStaleSample = false;

  if (!optionalRequested) {
    const pendingMsg = detailsStatus === "loading"
      ? "Fetching on-demand maintenance metrics…"
      : "Not requested yet (click Fetch Maintenance Metrics)";
    factors.push(v2FactorEntry("pr_merge_health", "PR Merge Health", "not_requested", null, 10, pendingMsg, { source: "maintenance" }));
    factors.push(v2FactorEntry("stale_issue_freshness", "Open Issue Freshness", "not_requested", null, 8, pendingMsg, { source: "maintenance" }));
    factors.push(v2FactorEntry("community_docs", "Community Governance Files", "not_requested", null, 7, pendingMsg, { source: "maintenance" }));
  } else {
    // 6. PR Merge Health (10)
    const pr = maint?.pullRequestMetrics;
    if (!pr || (pr.status !== "available" && pr.status !== "partial") || !isNonNegFinite(pr.sampleSize) || pr.sampleSize <= 0) {
      missingSignals.push("pr_merge_health");
      factors.push(v2FactorEntry("pr_merge_health", "PR Merge Health", "unavailable", null, 10, "Closed PR metrics unavailable", { source: "maintenance" }));
    } else {
      const ratePts = Math.round((pr.mergeRatePct / 100) * 6);
      const hrs = pr.medianMergeLatencyHours;
      const speedPts =
        typeof hrs === "number" && Number.isFinite(hrs)
          ? hrs <= 24 ? 4 : hrs <= 72 ? 3 : hrs <= 168 ? 2 : hrs <= 720 ? 1 : 0
          : 0;
      const prPts = Math.min(10, ratePts + speedPts);
      smallPrSample = pr.sampleSize < 5;
      const isPartialPr = pr.status === "partial" || smallPrSample;
      if (isPartialPr) anyPartialFactor = true;
      earnedPoints += prPts;
      availableWeight += 10;
      factors.push(
        v2FactorEntry(
          "pr_merge_health",
          "PR Merge Health",
          isPartialPr ? "partial" : "measured",
          prPts,
          10,
          `${pr.mergeRatePct}% merged (${pr.sampleSize} PRs), median ${hrs !== null ? `${hrs}h` : "—"}`,
          { source: "maintenance", evidenceLevel: "sampled" }
        )
      );
    }

    // 7. Stale Issue Freshness (8)
    const stale = maint?.staleIssueRatio;
    if (!stale || (stale.status !== "available" && stale.status !== "partial") || typeof stale.staleRatioPct !== "number") {
      missingSignals.push("stale_issue_freshness");
      factors.push(v2FactorEntry("stale_issue_freshness", "Open Issue Freshness", "unavailable", null, 8, "Open issue stale sample unavailable", { source: "maintenance" }));
    } else {
      const freshPts =
        stale.reason === "zero_open_issues_confirmed"
          ? 8
          : Math.max(0, Math.min(8, Math.round(((100 - stale.staleRatioPct) / 100) * 8)));
      limitedStaleSample = Boolean(stale.isLimitedEvidence);
      const isPartialStale = stale.status === "partial" || limitedStaleSample;
      if (isPartialStale) anyPartialFactor = true;
      earnedPoints += freshPts;
      availableWeight += 8;
      factors.push(
        v2FactorEntry(
          "stale_issue_freshness",
          "Open Issue Freshness",
          isPartialStale ? "partial" : "measured",
          freshPts,
          8,
          stale.reason === "zero_open_issues_confirmed"
            ? "0 open issues confirmed (VERIFIED)"
            : `${stale.staleRatioPct}% stale >90d in oldest ${stale.sampleSize} non-PR issues${limitedStaleSample ? " (limited evidence)" : ""}`,
          { source: "maintenance", evidenceLevel: stale.evidenceLevel || "sampled" }
        )
      );
    }

    // 8. Community Governance Files (7) — Strictly 4 non-overlapping files (contributing, codeOfConduct, issueTemplate, pullRequestTemplate)
    const comm = maint?.communityProfile;
    if (!comm || comm.status !== "available" || !comm.files || typeof comm.files !== "object") {
      missingSignals.push("community_docs");
      factors.push(v2FactorEntry("community_docs", "Community Governance Files", "unavailable", null, 7, "Community profile unavailable (HTTP 404 or failed)", { source: "maintenance" }));
    } else {
      const nonOverlappingFlags = [
        Boolean(comm.files.contributing),
        Boolean(comm.files.codeOfConduct),
        Boolean(comm.files.issueTemplate),
        Boolean(comm.files.pullRequestTemplate),
      ];
      const count = nonOverlappingFlags.filter(Boolean).length;
      const ptsMap = [0, 2, 3, 5, 7];
      const commPts = ptsMap[count];
      earnedPoints += commPts;
      availableWeight += 7;
      factors.push(
        v2FactorEntry(
          "community_docs",
          "Community Governance Files",
          "measured",
          commPts,
          7,
          `${count}/4 governance files present (Contributing, CoC, Issue/PR templates; README & License excluded)`,
          { source: "maintenance", evidenceLevel: "VERIFIED" }
        )
      );
    }
  }

  const confidence = computeConfidence({
    availableWeight,
    eligibleMaxWeight,
    deductions: [
      isTreeTruncated ? { points: 10, reason: "File tree truncated by GitHub" } : null,
      busFactor.available && busFactor.isSampledFallback
        ? { points: 8, reason: "Bus factor derived from recent commits sample (>100 contributors)" }
        : null,
      limitedStaleSample
        ? { points: 8, reason: "Limited non-PR sample size for stale issues" }
        : null,
      smallPrSample
        ? { points: 6, reason: "Small closed PR sample size (< 5 PRs)" }
        : null,
    ],
  });

  const minHealthThreshold = Math.ceil(eligibleMaxWeight * 0.5);

  if (emptyReason) {
    return {
      score: null,
      status: "insufficient_data",
      earnedPoints,
      availableWeight,
      eligibleMaxWeight,
      maxWeight: 100,
      optionalRequested,
      ...confidence,
      missingSignals,
      factors,
      reason: emptyReason,
    };
  }

  if (availableWeight < minHealthThreshold) {
    return {
      score: null,
      status: "insufficient_data",
      earnedPoints,
      availableWeight,
      eligibleMaxWeight,
      maxWeight: 100,
      optionalRequested,
      ...confidence,
      missingSignals,
      factors,
      reason: `Available evidence weight (${availableWeight}/${eligibleMaxWeight} eligible) is below minimum threshold (${minHealthThreshold}).`,
    };
  }

  const normalized = Math.max(0, Math.min(100, Math.round((earnedPoints / availableWeight) * 100)));
  const status = missingSignals.length > 0 || anyPartialFactor ? "partial" : "measured";

  return {
    score: normalized,
    status,
    earnedPoints,
    availableWeight,
    eligibleMaxWeight,
    maxWeight: 100,
    optionalRequested,
    ...confidence,
    missingSignals,
    factors,
  };
}

/**
 * Compute deterministic Risk Score (`v2.0`, 0-100, higher = higher risk).
 * Incorporates verified OSV exposure, bus-factor risk, and OpenSSF practice risk
 * alongside staleness, licensing, backlog, and structural fragility.
 */
export function scoreRiskV2(data = {}, options = {}) {
  const safeData = data && typeof data === "object" ? data : {};
  const availability =
    safeData.availability && typeof safeData.availability === "object" ? safeData.availability : {};
  const { nowMs } = options || {};

  const factors = [];
  const missingSignals = [];
  let riskPoints = 0;
  let availableWeight = 0;
  let anyPartialFactor = false;

  // 1. Maintenance Staleness (25)
  const pushedAtMs =
    typeof safeData.pushedAt === "string" && safeData.pushedAt.trim().length > 0
      ? Date.parse(safeData.pushedAt)
      : NaN;

  if (availability.pushedAt === "unavailable" || !Number.isFinite(pushedAtMs) || !Number.isFinite(nowMs)) {
    missingSignals.push("pushed_at");
    factors.push(
      v2FactorEntry(
        "staleness",
        "Maintenance Staleness",
        "unavailable",
        null,
        25,
        !Number.isFinite(nowMs) ? "Reference timestamp (nowMs) unavailable" : "Last push timestamp unavailable",
        { source: "github" }
      )
    );
  } else {
    const days = Math.max(0, (nowMs - pushedAtMs) / 86400000);
    const pts =
      days <= 30 ? 0 :
      days <= 90 ? 5 :
      days <= 180 ? 10 :
      days <= 365 ? 16 :
      days <= 730 ? 21 : 25;
    riskPoints += pts;
    availableWeight += 25;
    factors.push(
      v2FactorEntry("staleness", "Maintenance Staleness", "measured", pts, 25, `Last push ${Math.round(days)} day(s) ago`, {
        source: "github",
        evidenceLevel: "VERIFIED",
      })
    );
  }

  // 2. Legal / Licensing (15)
  const licenseState = resolveLicenseState(safeData, availability);
  if (licenseState.status === "unavailable") {
    missingSignals.push("license");
    factors.push(v2FactorEntry("legal", "License Clarity", "unavailable", null, 15, "License metadata unavailable or malformed", { source: "github" }));
  } else {
    const pts = licenseState.points === 25 ? 15 : licenseState.points === 12 ? 7 : 0;
    riskPoints += pts;
    availableWeight += 15;
    factors.push(v2FactorEntry("legal", "License Clarity", "measured", pts, 15, licenseState.reason, { source: "github", evidenceLevel: "VERIFIED" }));
  }

  // 3. Issue Backlog & Structural Fragility (10 = 6 + 2 + 2, evaluated independently)
  const openIssuesValid = availability.openIssues !== "unavailable" && isNonNegFinite(safeData.openIssues);
  const forksValid = availability.forks !== "unavailable" && isNonNegFinite(safeData.forks);
  if (!openIssuesValid || !forksValid) {
    if (!openIssuesValid) missingSignals.push("open_issues");
    if (!forksValid) missingSignals.push("forks");
    factors.push(v2FactorEntry("issue_backlog", "Issue Backlog Pressure", "unavailable", null, 6, "Open issues or forks count unavailable", { source: "github" }));
  } else {
    const ratio = safeData.openIssues / Math.max(safeData.forks, 10);
    const pts = ratio < 1 ? 0 : ratio < 3 ? 2 : ratio < 6 ? 4 : 6;
    riskPoints += pts;
    availableWeight += 6;
    factors.push(
      v2FactorEntry("issue_backlog", "Issue Backlog Pressure", "measured", pts, 6, `${safeData.openIssues} open issue(s) across ${safeData.forks} fork(s)`, {
        source: "github",
        evidenceLevel: "VERIFIED",
      })
    );
  }

  if (availability.isFork === "unavailable" || typeof safeData.isFork !== "boolean") {
    missingSignals.push("is_fork");
    factors.push(v2FactorEntry("fork_status", "Fork Status", "unavailable", null, 2, "Fork flag unavailable", { source: "github" }));
  } else {
    const pts = safeData.isFork ? 2 : 0;
    riskPoints += pts;
    availableWeight += 2;
    factors.push(
      v2FactorEntry("fork_status", "Fork Status", "measured", pts, 2, safeData.isFork ? "Repository is a fork" : "Original repository", {
        source: "github",
        evidenceLevel: "VERIFIED",
      })
    );
  }

  if (availability.size === "unavailable" || !isNonNegFinite(safeData.size)) {
    missingSignals.push("size");
    factors.push(v2FactorEntry("minimal_size", "Codebase Size", "unavailable", null, 2, "Repository size unavailable", { source: "github" }));
  } else {
    const pts = safeData.size < 5 ? 2 : 0;
    riskPoints += pts;
    availableWeight += 2;
    factors.push(
      v2FactorEntry("minimal_size", "Codebase Size", "measured", pts, 2, `${safeData.size} KB`, {
        source: "github",
        evidenceLevel: "VERIFIED",
      })
    );
  }

  // 4. Contributor Bus-Factor Risk (15)
  const busFactor = resolveBusFactorSource(safeData);
  if (!busFactor.available) {
    missingSignals.push("contributor_bus_factor");
    factors.push(
      v2FactorEntry("bus_factor_risk", "Contributor Concentration Risk", "unavailable", null, 15, busFactor.reason, {
        source: "maintenance",
      })
    );
  } else {
    let pts = 0;
    if (busFactor.busFactor50 === 1 && busFactor.top1SharePct >= 80) pts = 15;
    else if (busFactor.busFactor50 === 1) pts = 11;
    else if (busFactor.busFactor50 === 2) pts = 6;
    else if (busFactor.busFactor50 === 3) pts = 2;

    riskPoints += pts;
    availableWeight += 15;
    if (busFactor.isSampledFallback) anyPartialFactor = true;

    factors.push(
      v2FactorEntry(
        "bus_factor_risk",
        "Contributor Concentration Risk",
        busFactor.isSampledFallback ? "partial" : "measured",
        pts,
        15,
        `Bus factor ${busFactor.busFactor50} (top contributor share: ${busFactor.top1SharePct}%)`,
        { source: "maintenance", evidenceLevel: busFactor.evidenceLevel }
      )
    );
  }

  // 5. Verified OSV Vulnerability Risk (25)
  const osv = evaluateOsvExposure(safeData);
  if (!osv.available) {
    missingSignals.push("osv_vulnerabilities");
    factors.push(
      v2FactorEntry(
        "osv_security_risk",
        "Dependency Vulnerability Risk",
        osv.isLoading ? "calculating" : "unavailable",
        null,
        25,
        osv.reason,
        { source: "osv" }
      )
    );
  } else {
    const pts = Math.min(25, Math.round((osv.penalty60 / 60) * 25));
    riskPoints += pts;
    availableWeight += 25;
    if (osv.isPartial) anyPartialFactor = true;

    factors.push(
      v2FactorEntry(
        "osv_security_risk",
        "Dependency Vulnerability Risk",
        osv.isPartial ? "partial" : "measured",
        pts,
        25,
        osv.advisoryCount === 0
          ? `0 verified advisories across ${osv.queriedPackages} packages`
          : `${osv.advisoryCount} advisories (${osv.criticalCount} critical, ${osv.highCount} high${osv.unknownSeverityCount > 0 ? `, ${osv.unknownSeverityCount} UNKNOWN` : ""})`,
        { source: "osv", evidenceLevel: "VERIFIED" }
      )
    );
  }

  // 6. OpenSSF Practice Risk (10)
  const sc = resolveScorecardMetric(safeData);
  if (!sc.available) {
    missingSignals.push("openssf_scorecard");
    factors.push(
      v2FactorEntry(
        "scorecard_risk",
        "OpenSSF Practice Risk",
        sc.isLoading ? "calculating" : "unavailable",
        null,
        10,
        sc.reason,
        { source: "scorecard" }
      )
    );
  } else {
    const pts = Math.max(0, Math.min(10, Math.round(((10 - sc.score10) / 10) * 10)));
    riskPoints += pts;
    availableWeight += 10;
    if (sc.isPartial) anyPartialFactor = true;

    factors.push(
      v2FactorEntry(
        "scorecard_risk",
        "OpenSSF Practice Risk",
        sc.isPartial ? "partial" : "measured",
        pts,
        10,
        `OpenSSF Scorecard ${sc.score10}/10`,
        { source: "scorecard", evidenceLevel: "VERIFIED" }
      )
    );
  }

  const scInconclusiveRatio =
    sc.available && sc.totalChecks > 0 ? sc.inconclusiveChecks / sc.totalChecks : 0;

  const confidence = computeConfidence({
    availableWeight,
    eligibleMaxWeight: 100,
    deductions: [
      busFactor.available && busFactor.isSampledFallback
        ? { points: 8, reason: "Bus factor derived from recent commits sample (>100 contributors)" }
        : null,
      osv.available && (osv.scanStatus === "partial" || osv.unpinnedPackages > 0)
        ? { points: 10, reason: "Partial OSV lockfile coverage" }
        : null,
      osv.available && osv.unknownSeverityCount > 0
        ? { points: 8, reason: `${osv.unknownSeverityCount} OSV finding(s) have UNKNOWN severity` }
        : null,
      sc.available && scInconclusiveRatio > 0.25
        ? { points: 5, reason: "High ratio of inconclusive (-1) Scorecard checks" }
        : null,
    ],
  });

  if (availableWeight < MIN_EVIDENCE_WEIGHT) {
    return {
      score: null,
      status: "insufficient_data",
      earnedPoints: riskPoints,
      availableWeight,
      eligibleMaxWeight: 100,
      maxWeight: 100,
      ...confidence,
      missingSignals,
      factors,
      baseLevel: null,
      level: "Insufficient Data",
      reason: `Available evidence weight (${availableWeight}/100) is below minimum threshold (${MIN_EVIDENCE_WEIGHT}).`,
    };
  }

  const normalized = Math.max(0, Math.min(100, Math.round((riskPoints / availableWeight) * 100)));
  const status = missingSignals.length > 0 || anyPartialFactor ? "partial" : "measured";
  const baseLevel = getBaseRiskLevel(normalized);

  return {
    score: normalized,
    status,
    earnedPoints: riskPoints,
    availableWeight,
    eligibleMaxWeight: 100,
    maxWeight: 100,
    ...confidence,
    missingSignals,
    factors,
    baseLevel,
    level: status === "partial" ? `${baseLevel} (Partial)` : baseLevel,
  };
}

/**
 * Compute all Deterministic Scoring v2 (`v2.0`) outputs.
 */
export function computeScoresV2(rawData = {}, arch = null, options = {}) {
  const health = scoreHealthV2(rawData, arch);
  const risk = scoreRiskV2(rawData, options);
  const security = scoreSecurityV2(rawData);

  return {
    scoringVersion: SCORING_VERSION_V2,
    health,
    risk,
    security,
    maintainability: {
      score: null,
      status: "not_measured",
      reason: "Maintainability cannot be measured reliably without static code analysis (planned in Phase 3).",
    },
    performance: {
      score: null,
      status: "not_measured",
      reason: "Runtime performance cannot be measured statically from GitHub repository metadata.",
    },
    onboardingComplexity: calcOnboardingComplexitySafe(rawData),
  };
}
