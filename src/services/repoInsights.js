/**
 * RepoMedic Diagnostic Engine
 * Computes repository diagnostics strictly from fetched GitHub API data.
 * Unmeasured or unavailable metrics are represented explicitly as null with status metadata.
 */

import { buildGraphData } from './graphBuilder.js';
import { computeScores, computeScoresV2, detectRepoHygiene } from './scoring.js';
import { computeInitialVulnerabilityScan } from './osvApi.js';
import { buildMaintenanceMetrics } from './maintenanceMetrics.js';
import { computeInitialScorecardState } from './scorecardApi.js';

function resolveTreeState(data = {}, fileTree = []) {
  const availability = data?.availability?.fileTree;
  if (data?.fileTreeState === "unavailable" || availability === "unavailable") {
    return "unavailable";
  }
  if (data?.fileTreeState === "truncated" || data?.fileTreeTruncated === true) {
    return "truncated";
  }
  if (data?.fileTreeState === "complete") {
    return "complete";
  }
  if (availability === "empty_repo" || (Array.isArray(fileTree) && fileTree.length > 0)) {
    return "complete";
  }
  return "unavailable";
}

// ── Tech-stack enrichment ───────────────────────────────────────────────────
const LANG_META = {
  JavaScript: { category: "Language", color: "#f7df1e" },
  TypeScript: { category: "Language", color: "#3178c6" },
  Python:     { category: "Language", color: "#3572A5" },
  Java:       { category: "Language", color: "#b07219" },
  "C++":      { category: "Language", color: "#f34b7d" },
  C:          { category: "Language", color: "#555555" },
  Go:         { category: "Language", color: "#00add8" },
  Rust:       { category: "Language", color: "#dea584" },
  Ruby:       { category: "Language", color: "#701516" },
  PHP:        { category: "Language", color: "#4f5d95" },
  Swift:      { category: "Language", color: "#F05138" },
  Kotlin:     { category: "Language", color: "#7F52FF" },
  Dart:       { category: "Language", color: "#00B4AB" },
  HTML:       { category: "Markup",   color: "#e34c26" },
  CSS:        { category: "Styling",  color: "#563d7c" },
  SCSS:       { category: "Styling",  color: "#c6538c" },
  Shell:      { category: "Scripting",color: "#89e051" },
  Dockerfile: { category: "DevOps",   color: "#2496ed" },
  Makefile:   { category: "Build",    color: "#427819" },
  Vue:        { category: "Framework",color: "#41b883" },
  Svelte:     { category: "Framework",color: "#ff3e00" },
};

export function enrichTechStack(techStack = []) {
  const safeStack = Array.isArray(techStack) ? techStack : [];
  return safeStack.slice(0, 12).map((t) => {
    const meta = LANG_META[t.name] || { category: "Other", color: "#F4C542" };
    return {
      ...t,
      category: meta.category,
      color: meta.color,
      usage: t.pct,
      version: "detected",
    };
  });
}

// ── README → Smart Summary ───────────────────────────────────────────────────
export function generateReadmeSummary(readmeText, data) {
  const starsDisplay = typeof data.stars === "number" && Number.isFinite(data.stars) ? data.stars.toLocaleString() : "0";
  if (!readmeText || readmeText.length < 50) {
    return `${data.repoName} is a ${data.language || "multi-language"} repository ` +
      `with ${starsDisplay} stars. No detailed README was found — ` +
      `consider adding documentation to improve developer onboarding.`;
  }

  // Pull first meaningful paragraph from README
  const lines = readmeText
    .replace(/```[\s\S]*?```/g, "")     // strip code blocks
    .replace(/!\[.*?\]\(.*?\)/g, "")    // strip images
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1") // unwrap links
    .replace(/#{1,6}\s/g, "")           // strip headers
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 40 && !l.startsWith("|") && !l.startsWith("-"));

  const snippet = lines[0] || data.description || "";
  const trimmed = snippet.length > 280 ? snippet.slice(0, 277) + "…" : snippet;

  return trimmed ||
    `${data.repoName} is an open-source ${data.language} project with strong community traction (${starsDisplay} ⭐).`;
}

// ── Architecture Analysis ───────────────────────────────────────────────────
export function analyzeArchitecture(fileTree = [], data = {}, nowMs = Date.now()) {
  const safeTree = Array.isArray(fileTree) ? fileTree : [];
  const hygiene = detectRepoHygiene(safeTree);
  const { paths, hasTests, hasTestConfig, hasDocker, hasCI, hasDocs } = hygiene;
  const totalFiles = safeTree.filter((f) => f?.type === "blob").length || 0;
  const fileTreeState = resolveTreeState(data, safeTree);
  const isTruncated = fileTreeState === "truncated";

  const hasSrc      = paths.some((p) => /^src\//i.test(p));
  const hasPackages = paths.some((p) => /^packages\//i.test(p));
  const hasApps     = paths.some((p) => /^apps\//i.test(p));

  const isMonorepo = hasPackages || hasApps;
  const type = isMonorepo ? "Monorepo" : "Single Package";

  // Detect primary pattern
  const hasSrcComponents = paths.some((p) => /src\/components/i.test(p));
  const hasFeatureDirs   = paths.some((p) => /features?\/|modules?\//i.test(p));
  const pattern = hasFeatureDirs
    ? "Feature-based"
    : hasSrcComponents
    ? "Component-driven"
    : isMonorepo
    ? "Layered Monorepo"
    : "Flat / Minimal";

  // Top-level dirs
  const topDirs = [
    ...new Set(
      paths
        .filter((p) => p.includes("/"))
        .map((p) => p.split("/")[0])
    ),
  ].slice(0, 8);

  // Strengths
  const strengths = [];
  if (hasCI)    strengths.push("Automated CI/CD pipeline detected");
  if (hasTests) strengths.push("Test suite present — quality focus");
  if (hasDocs)  strengths.push("Dedicated docs directory — good for onboarding");
  if (hasDocker) strengths.push("Containerized — reproducible environments");
  if (hasSrc)   strengths.push("Organized src/ structure — clear separation");
  if (data.stars > 1000) strengths.push("High community adoption (" + data.stars.toLocaleString() + " ⭐)");
  if (strengths.length === 0) strengths.push("Clean, minimal repository structure");

  // Concerns
  const concerns = [];
  const treeNote = isTruncated ? " (sampled from truncated file tree)" : "";
  if (!hasTests && hasTestConfig) {
    concerns.push(`Test runner config detected, but no test files found${treeNote}`);
  } else if (!hasTests) {
    concerns.push(`No test files detected${treeNote} — reliability risk`);
  }
  if (!hasCI)    concerns.push(`No CI/CD config found${treeNote} — manual deployments`);
  if (!hasDocs)  concerns.push(`Missing docs/ directory${treeNote} — onboarding friction`);
  if (!hasDocker) concerns.push(`No Docker config${treeNote} — environment inconsistency risk`);
  const pushedAtMs = typeof data.pushedAt === "string" ? Date.parse(data.pushedAt) : NaN;
  const daysSincePush = Number.isFinite(pushedAtMs) ? (nowMs - pushedAtMs) / 86400000 : null;
  if (daysSincePush !== null && daysSincePush > 180) concerns.push("Low recent activity — possible maintenance risk");
  if (typeof data.openIssues === "number" && data.openIssues > 200) concerns.push(`${data.openIssues} open issues — backlog pressure`);
  if (concerns.length === 0) concerns.push("No major structural concerns identified");

  return {
    type,
    pattern,
    totalFiles,
    fileTreeState,
    isTruncated,
    topDirs,
    hasTests,
    hasTestConfig,
    hasDocker,
    hasCI,
    hasDocs,
    isMonorepo,
    strengths: strengths.slice(0, 4),
    concerns:  concerns.slice(0, 4),
  };
}

// ── Smart Suggestions ──────────────────────────────────────────────────────────
export function generateSuggestions(data = {}, arch = {}, nowMs = Date.now()) {
  const suggestions = [];
  const pushedAtMs = typeof data.pushedAt === "string" ? Date.parse(data.pushedAt) : NaN;
  const daysSincePush = Number.isFinite(pushedAtMs) ? (nowMs - pushedAtMs) / 86400000 : null;
  const readmeLength = typeof data.readmeText === "string" ? data.readmeText.length : 0;
  const topicCount = Array.isArray(data.topics) ? data.topics.length : 0;

  if (!arch.hasTests) {
    suggestions.push({
      priority: "HIGH",
      category: "Quality",
      icon: "🧪",
      title: "Add a test suite",
      description: `No test files were detected in ${data.repoName}. Untested code is a reliability risk. Start with unit tests for core utilities and add integration tests for critical paths. Tools like Jest, Vitest, or Pytest are great starting points.`,
      effort: "High",
      impact: "High",
    });
  }

  if (!arch.hasCI) {
    suggestions.push({
      priority: "HIGH",
      category: "DevOps",
      icon: "🚀",
      title: "Set up a CI/CD pipeline",
      description: `No GitHub Actions or CI config found. Adding automated testing, linting, and deployment on every pull request will catch bugs earlier and speed up your release cycle significantly.`,
      effort: "Medium",
      impact: "High",
    });
  }

  if (data.license === "None") {
    suggestions.push({
      priority: "HIGH",
      category: "Legal",
      icon: "⚖️",
      title: "Add an open-source license",
      description: `${data.repoName} has no license, which means contributors have no legal clarity on usage rights. Add an MIT, Apache 2.0, or GPL license to unlock contributions and commercial use.`,
      effort: "Low",
      impact: "High",
    });
  }

  if (!arch.hasDocker) {
    suggestions.push({
      priority: "MEDIUM",
      category: "DevOps",
      icon: "🐳",
      title: "Containerize with Docker",
      description: `Adding a Dockerfile and docker-compose.yml ensures every contributor runs an identical environment. This eliminates "works on my machine" bugs and simplifies deployment to cloud providers.`,
      effort: "Medium",
      impact: "Medium",
    });
  }

  if (!arch.hasDocs) {
    suggestions.push({
      priority: "MEDIUM",
      category: "Documentation",
      icon: "📚",
      title: "Create a /docs directory",
      description: `A structured docs/ folder with architecture decisions, API reference, and contributor guide drastically reduces onboarding time. Consider adding ADRs (Architecture Decision Records) for major choices.`,
      effort: "Medium",
      impact: "Medium",
    });
  }

  if (daysSincePush !== null && daysSincePush > 180) {
    suggestions.push({
      priority: "MEDIUM",
      category: "Maintenance",
      icon: "⚡",
      title: "Update stale dependencies",
      description: `Last push was ${Math.round(daysSincePush)} days ago. Dependency drift accumulates security vulnerabilities and breaking API changes. Run \`npm audit\` or \`pip list --outdated\` to identify what needs updating.`,
      effort: "Medium",
      impact: "High",
    });
  }

  if (data.openIssues > 100) {
    suggestions.push({
      priority: "MEDIUM",
      category: "Community",
      icon: "🏷️",
      title: `Triage ${data.openIssues} open issues`,
      description: `A large open issue backlog signals poor triage hygiene. Label issues as "good first issue", "bug", "enhancement" and close stale ones. This improves contributor experience and project health perception.`,
      effort: "Low",
      impact: "Medium",
    });
  }

  if (readmeLength < 500) {
    suggestions.push({
      priority: "LOW",
      category: "Documentation",
      icon: "📝",
      title: "Expand the README",
      description: `The README is quite short (${Math.round(readmeLength / 100) * 100} chars). Add installation instructions, usage examples, a screenshot or demo GIF, and a contributing guide. First impressions matter for open-source adoption.`,
      effort: "Low",
      impact: "Medium",
    });
  }

  if (topicCount < 3) {
    suggestions.push({
      priority: "LOW",
      category: "Discoverability",
      icon: "🔍",
      title: "Add repository topics",
      description: `${data.repoName} has only ${topicCount} topic tag(s). Adding 5–10 relevant topics (e.g., your language, framework, domain) makes your repo discoverable in GitHub search and Explore.`,
      effort: "Low",
      impact: "Low",
    });
  }

  // Always include a positive diagnostic tip
  suggestions.push({
    priority: "LOW",
    category: "Performance",
    icon: "📦",
    title: "Enable GitHub Insights & Dependency Graph",
    description: `Enable the GitHub Dependency graph and Dependabot alerts in repository settings. This gives you automated PRs for security patches and a visual map of your supply chain — zero setup time required.`,
    effort: "Low",
    impact: "Low",
  });

  return suggestions.slice(0, 8);
}

// ── Commit activity ─────────────────────────────────────────────────────────
export function processCommitActivity(weeklyActivity) {
  if (Array.isArray(weeklyActivity) && weeklyActivity.length > 0) {
    return weeklyActivity;
  }
  return [];
}

// ── Code metrics (verified tree counts + explicit unmeasured markers) ──────
export function calcCodeMetrics(data = {}, fileTree = []) {
  const safeTree = Array.isArray(fileTree) ? fileTree : [];
  const treeState = resolveTreeState(data, safeTree);
  const blobCount = safeTree.filter((f) => f?.type === "blob").length;
  const isEmptyRepo = data?.availability?.fileTree === "empty_repo" && treeState === "complete";
  const hasMeasurableTree = treeState !== "unavailable" && (blobCount > 0 || isEmptyRepo);
  const totalFiles = hasMeasurableTree ? blobCount : null;
  const hasSize = typeof data.size === "number" && data.size > 0;
  const estimatedLines = hasSize ? Math.round(data.size * 4.2) : null; // rough heuristic: 1 KB ≈ 4.2 lines
  const totalLines = estimatedLines === null
    ? null
    : estimatedLines > 1000000
      ? (estimatedLines / 1000000).toFixed(1) + "M"
      : estimatedLines > 1000
        ? Math.round(estimatedLines / 1000) + "K"
        : String(estimatedLines);

  return {
    totalFiles,
    totalFilesTruncated: treeState === "truncated",
    fileTreeState: treeState,
    totalLines,
    testCoverage: null,
    duplication:  null,
    complexity:   null,
    techDebt:     null,
    avgFileSize:  null,
    lintErrors:   null,
    status: {
      totalFiles:   hasMeasurableTree ? treeState : "unavailable",
      totalLines:   hasSize ? "heuristic" : "unavailable",
      testCoverage: "not_measured",
      duplication:  "not_measured",
      complexity:   "not_measured",
      techDebt:     "not_measured",
      avgFileSize:  "not_measured",
      lintErrors:   "not_measured",
    },
  };
}

// ── Master builder ──────────────────────────────────────────────────────────
export function buildAnalysis(rawData = {}, options = {}) {
  const nowMs =
    typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : typeof rawData?.maintenanceDetails?.fetchedAtMs === "number" &&
          Number.isFinite(rawData.maintenanceDetails.fetchedAtMs)
        ? rawData.maintenanceDetails.fetchedAtMs
        : typeof rawData?.fetchedAtMs === "number" && Number.isFinite(rawData.fetchedAtMs)
          ? rawData.fetchedAtMs
          : Date.now();

  const safeFileTree = Array.isArray(rawData.fileTree) ? rawData.fileTree : [];
  const safeTechStack = Array.isArray(rawData.techStack) ? rawData.techStack : [];
  const safeTopics = Array.isArray(rawData.topics) ? rawData.topics : [];
  const safeReadmeText = typeof rawData.readmeText === "string" ? rawData.readmeText : "";

  const arch = analyzeArchitecture(safeFileTree, rawData, nowMs);
  const techStack = enrichTechStack(safeTechStack);
  const readmeSummary = generateReadmeSummary(safeReadmeText, rawData);
  const smartSuggestions = generateSuggestions(rawData, arch, nowMs);
  const vulnerabilities = Array.isArray(rawData.vulnerabilities) ? rawData.vulnerabilities : [];
  const vulnerabilityScan =
    rawData.vulnerabilityScan && typeof rawData.vulnerabilityScan === "object"
      ? rawData.vulnerabilityScan
      : computeInitialVulnerabilityScan(rawData.dependencyInventory);
  const maintenanceMetrics = buildMaintenanceMetrics(rawData, nowMs);
  const scorecard =
    rawData.scorecard &&
    typeof rawData.scorecard === "object" &&
    typeof rawData.scorecard.status === "string"
      ? rawData.scorecard
      : computeInitialScorecardState({ isPrivate: Boolean(rawData.isPrivate) });

  const scoringVersionRequested = options?.scoringVersion;
  const scores =
    scoringVersionRequested === "v1.0"
      ? computeScores(rawData, arch, { nowMs })
      : computeScoresV2(
          {
            ...rawData,
            vulnerabilities,
            vulnerabilityScan,
            maintenanceMetrics,
            scorecard,
          },
          arch,
          { nowMs }
        );
  const commitActivity = processCommitActivity(rawData.weeklyActivity);
  const commitActivityStatus =
    rawData.availability?.commitActivity === "available" || commitActivity.length > 0
      ? "available"
      : "unavailable";
  const validDetailStatuses = new Set(["available", "computing_202", "no_content_204", "unavailable"]);
  const commitActivityDetail = validDetailStatuses.has(rawData.commitActivityDetail)
    ? rawData.commitActivityDetail
    : commitActivityStatus;
  const codeMetrics = calcCodeMetrics(rawData, safeFileTree);

  // Format dates
  const updatedMs = typeof rawData.updatedAt === "string" ? Date.parse(rawData.updatedAt) : NaN;
  const createdMs = typeof rawData.createdAt === "string" ? Date.parse(rawData.createdAt) : NaN;
  const lastUpdated = Number.isFinite(updatedMs)
    ? new Date(updatedMs).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
    : "Unknown";
  const createdYear = Number.isFinite(createdMs) ? new Date(createdMs).getFullYear() : "Unknown";

  // Last commit display
  const pushedMs = typeof rawData.pushedAt === "string" ? Date.parse(rawData.pushedAt) : NaN;
  const lastCommit = Number.isFinite(pushedMs) ? timeAgo(pushedMs, nowMs) : "Unknown";

  return {
    // Identity
    repoName:    rawData.repoName,
    repoUrl:     rawData.repoUrl,
    isPrivate:   Boolean(rawData.isPrivate),
    description: rawData.description,
    readmeSummary,

    // Owner
    ownerLogin:  rawData.ownerLogin,
    ownerAvatar: rawData.ownerAvatar,
    ownerType:   rawData.ownerType,

    // Stats
    stars:        rawData.stars,
    forks:        rawData.forks,
    openIssues:   rawData.openIssues,
    watchers:     rawData.watchers,
    contributors: typeof rawData.totalContributors === "number" && Number.isFinite(rawData.totalContributors)
      ? rawData.totalContributors
      : null,
    contributorsStatus:
      rawData.availability?.contributors ||
      (typeof rawData.totalContributors === "number" && Number.isFinite(rawData.totalContributors)
        ? "available"
        : "unavailable"),
    contributorCountDetail:
      rawData.contributorCountDetail ||
      (typeof rawData.totalContributors === "number" && Number.isFinite(rawData.totalContributors)
        ? "exact"
        : "unavailable"),
    language:     rawData.language,
    license:      rawData.license,
    topics:       safeTopics,
    homepage:     rawData.homepage,
    size:         rawData.size,
    defaultBranch: rawData.defaultBranch,
    lastUpdated,
    createdAt:    String(createdYear),
    lastCommit,
    lastCommitSha: typeof rawData.lastCommitSha === "string" && rawData.lastCommitSha.trim()
      ? rawData.lastCommitSha.trim()
      : null,

    // Scores (v1.0 deterministic)
    scoringVersion: scores.scoringVersion,
    healthScore:    scores.health.score,
    riskScore:      scores.risk.score,
    riskLevel:      scores.risk.level,
    maintainabilityScore: scores.maintainability.score,
    securityScore:        scores.security.score,
    performanceScore:     scores.performance.score,
    onboardingComplexity: scores.onboardingComplexity,
    scoreStatus: {
      health:          scores.health.status,
      risk:            scores.risk.status,
      maintainability: scores.maintainability.status,
      security:        scores.security.status,
      performance:     scores.performance.status,
    },
    scoreDetails: {
      health:          scores.health,
      risk:            scores.risk,
      maintainability: scores.maintainability,
      security:        scores.security,
      performance:     scores.performance,
    },

    // Derived data
    techStack,
    architecture: arch,
    smartSuggestions,
    vulnerabilities,
    vulnerabilityScan,
    maintenanceMetrics,
    scorecard,
    dependencyInventory: rawData.dependencyInventory || null,
    commitActivity,
    commitActivityStatus,
    commitActivityDetail,
    commitActivitySkipReason: rawData.commitActivitySkipReason || null,
    fileTreeState: arch.fileTreeState,
    fileTreeTruncated: arch.isTruncated,
    codeMetrics,
    staticCodeIndex: rawData.staticCodeIndex || null,

    // Knowledge Graph — structural dependency map (AST STATIC when staticCodeIndex exists, else HEURISTIC)
    knowledgeGraph: buildGraphData({
      ...rawData,
      fileTree: safeFileTree,
      techStack: safeTechStack,
      topics: safeTopics,
    }),

    // Meta
    requestBudget: rawData.requestBudget ? { ...rawData.requestBudget } : null,
    analyzedAt: new Date(nowMs).toISOString(),
  };
}

function timeAgo(dateMs, nowMs = Date.now()) {
  const secs = Math.max(0, (nowMs - dateMs) / 1000);
  if (secs < 3600)  return Math.floor(secs / 60) + " min ago";
  if (secs < 86400) return Math.floor(secs / 3600) + " hours ago";
  if (secs < 2592000) return Math.floor(secs / 86400) + " days ago";
  if (secs < 31536000) return Math.floor(secs / 2592000) + " months ago";
  return Math.floor(secs / 31536000) + " years ago";
}
