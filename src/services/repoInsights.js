/**
 * RepoMedic Diagnostic Engine
 * Computes repository diagnostics strictly from fetched GitHub API data.
 * Unmeasured or unavailable metrics are represented explicitly as null with status metadata.
 */

import { buildGraphData } from './graphBuilder';

// ── Score Calculators ───────────────────────────────────────────────────────

function calcHealthScore(data) {
  let score = 80; // baseline

  // Stars signal community trust
  if (data.stars > 10000) score += 7;
  else if (data.stars > 1000) score += 4;
  else if (data.stars > 100) score += 2;
  else score -= 3;

  // Recent activity (pushedAt within days)
  const daysSincePush = (Date.now() - new Date(data.pushedAt)) / 86400000;
  if (daysSincePush < 7)  score += 5;
  else if (daysSincePush < 30) score += 2;
  else if (daysSincePush > 365) score -= 8;

  // Has description
  if (data.description && data.description.length > 20) score += 2;

  // Has license
  if (data.license && data.license !== "None") score += 3;

  // Has homepage
  if (data.homepage) score += 1;

  // Topics
  if (data.topics.length > 3) score += 2;

  // Open issues ratio
  if (data.forks > 0) {
    const issueRatio = data.openIssues / Math.max(data.forks, 1);
    if (issueRatio > 5) score -= 5;
    else if (issueRatio < 1) score += 2;
  }

  return Math.max(40, Math.min(99, score));
}

function calcRiskScore(data) {
  let risk = 15; // baseline low

  const daysSincePush = (Date.now() - new Date(data.pushedAt)) / 86400000;
  if (daysSincePush > 730) risk += 30;
  else if (daysSincePush > 365) risk += 18;
  else if (daysSincePush > 90) risk += 8;

  if (data.license === "None") risk += 10;
  if (!data.description || data.description.length < 10) risk += 6;
  if (data.openIssues > 500) risk += 8;
  if (data.forks === 0 && data.stars < 10) risk += 5;
  if (data.isFork) risk += 3;

  return Math.max(5, Math.min(85, risk));
}

function calcOnboardingComplexity(data) {
  // 1 (easy) → 5 (hard)
  let c = 2;
  if (data.techStack.length > 6) c += 1;
  if (data.size > 50000) c += 1;
  if (data.readmeText.length < 200) c += 1;
  c = Math.min(5, Math.max(1, c));
  return c;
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

export function enrichTechStack(techStack) {
  return techStack.slice(0, 12).map((t) => {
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
  if (!readmeText || readmeText.length < 50) {
    return `${data.repoName} is a ${data.language || "multi-language"} repository ` +
      `with ${data.stars.toLocaleString()} stars. No detailed README was found — ` +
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
    `${data.repoName} is an open-source ${data.language} project with strong community traction (${data.stars.toLocaleString()} ⭐).`;
}

// ── Architecture Analysis ───────────────────────────────────────────────────
export function analyzeArchitecture(fileTree, data) {
  const paths = fileTree.map((f) => f.path || "");
  const totalFiles = fileTree.filter((f) => f.type === "blob").length || 0;

  // Detect patterns
  const hasTests   = paths.some((p) => /test|spec|__test__|jest/i.test(p));
  const hasDocker  = paths.some((p) => /dockerfile|docker-compose/i.test(p));
  const hasCI      = paths.some((p) => /\.github\/workflows|\.circleci|\.travis/i.test(p));
  const hasDocs    = paths.some((p) => /^docs?\//i.test(p));
  const hasSrc     = paths.some((p) => /^src\//i.test(p));
  const hasPackages = paths.some((p) => /^packages\//i.test(p));
  const hasApps    = paths.some((p) => /^apps\//i.test(p));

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
  if (!hasTests) concerns.push("No test files detected — reliability risk");
  if (!hasCI)    concerns.push("No CI/CD config found — manual deployments");
  if (!hasDocs)  concerns.push("Missing docs/ directory — onboarding friction");
  if (!hasDocker) concerns.push("No Docker config — environment inconsistency risk");
  const daysSincePush = (Date.now() - new Date(data.pushedAt)) / 86400000;
  if (daysSincePush > 180) concerns.push("Low recent activity — possible maintenance risk");
  if (data.openIssues > 200) concerns.push(`${data.openIssues} open issues — backlog pressure`);
  if (concerns.length === 0) concerns.push("No major structural concerns identified");

  return {
    type,
    pattern,
    totalFiles,
    topDirs,
    hasTests,
    hasDocker,
    hasCI,
    hasDocs,
    isMonorepo,
    strengths: strengths.slice(0, 4),
    concerns:  concerns.slice(0, 4),
  };
}

// ── Smart Suggestions ──────────────────────────────────────────────────────────
export function generateSuggestions(data, arch) {
  const suggestions = [];
  const daysSincePush = (Date.now() - new Date(data.pushedAt)) / 86400000;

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

  if (daysSincePush > 180) {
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

  if (data.readmeText.length < 500) {
    suggestions.push({
      priority: "LOW",
      category: "Documentation",
      icon: "📝",
      title: "Expand the README",
      description: `The README is quite short (${Math.round(data.readmeText.length / 100) * 100} chars). Add installation instructions, usage examples, a screenshot or demo GIF, and a contributing guide. First impressions matter for open-source adoption.`,
      effort: "Low",
      impact: "Medium",
    });
  }

  if (data.topics.length < 3) {
    suggestions.push({
      priority: "LOW",
      category: "Discoverability",
      icon: "🔍",
      title: "Add repository topics",
      description: `${data.repoName} has only ${data.topics.length} topic tag(s). Adding 5–10 relevant topics (e.g., your language, framework, domain) makes your repo discoverable in GitHub search and Explore.`,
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
export function calcCodeMetrics(data, fileTree) {
  const hasFileTree = Array.isArray(fileTree) && fileTree.length > 0;
  const totalFiles = hasFileTree ? fileTree.filter(f => f.type === "blob").length : null;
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
    totalLines,
    testCoverage: null,
    duplication:  null,
    complexity:   null,
    techDebt:     null,
    avgFileSize:  null,
    lintErrors:   null,
    status: {
      totalFiles:   hasFileTree ? "measured" : "unavailable",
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
export function buildAnalysis(rawData) {
  const arch = analyzeArchitecture(rawData.fileTree, rawData);
  const onboardingComplexity = calcOnboardingComplexity(rawData);

  const healthScore       = calcHealthScore(rawData);
  const riskScore         = calcRiskScore(rawData);
  const maintainability   = null;
  const securityScore     = null;
  const performanceScore  = null;

  const techStack = enrichTechStack(rawData.techStack);
  const readmeSummary = generateReadmeSummary(rawData.readmeText, rawData);
  const smartSuggestions = generateSuggestions(rawData, arch);
  const vulnerabilities = [];
  const commitActivity  = processCommitActivity(rawData.weeklyActivity);
  const codeMetrics = calcCodeMetrics(rawData, rawData.fileTree);

  // Format dates
  const lastUpdated = new Date(rawData.updatedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const createdYear = new Date(rawData.createdAt).getFullYear();

  // Last commit display
  const lastCommit = rawData.pushedAt
    ? timeAgo(new Date(rawData.pushedAt))
    : "Unknown";

  return {
    // Identity
    repoName:    rawData.repoName,
    repoUrl:     rawData.repoUrl,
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
    contributors: rawData.totalContributors,
    language:     rawData.language,
    license:      rawData.license,
    topics:       rawData.topics,
    homepage:     rawData.homepage,
    size:         rawData.size,
    defaultBranch: rawData.defaultBranch,
    lastUpdated,
    createdAt:    String(createdYear),
    lastCommit,
    lastCommitSha: rawData.lastCommitSha,

    // Scores
    healthScore,
    riskScore,
    maintainabilityScore: maintainability,
    securityScore,
    performanceScore,
    onboardingComplexity,
    scoreStatus: {
      health:          "measured",
      risk:            "measured",
      maintainability: "not_measured",
      security:        "not_measured",
      performance:     "not_measured",
    },

    // Derived data
    techStack,
    architecture: arch,
    smartSuggestions,
    vulnerabilities,
    vulnerabilityScan: {
      status: "not_scanned",
      source: null,
      message: "Dependency vulnerability scanning is not implemented yet.",
    },
    commitActivity,
    commitActivityStatus: commitActivity.length > 0 ? "available" : "unavailable",
    codeMetrics,

    // Knowledge Graph — structural dependency map
    knowledgeGraph: buildGraphData(rawData),

    // Meta
    analyzedAt: new Date().toISOString(),
  };
}

function timeAgo(date) {
  const secs = (Date.now() - date) / 1000;
  if (secs < 3600)  return Math.floor(secs / 60) + " min ago";
  if (secs < 86400) return Math.floor(secs / 3600) + " hours ago";
  if (secs < 2592000) return Math.floor(secs / 86400) + " days ago";
  if (secs < 31536000) return Math.floor(secs / 2592000) + " months ago";
  return Math.floor(secs / 31536000) + " years ago";
}
