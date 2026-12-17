const BASE = "https://api.github.com";

/** Parse "owner/repo" from any GitHub URL shape */
export function parseGitHubUrl(url) {
  try {
    const trimmed = url.trim();
    if (!trimmed) return null;

    // 1. Check if it's a simple "owner/repo" shorthand
    const shortcodeMatch = trimmed.match(/^([\w.-]+)\/([\w.-]+)$/);
    if (shortcodeMatch) {
      return { owner: shortcodeMatch[1], repo: shortcodeMatch[2] };
    }

    // 2. Parse full URL / SSH shapes
    const cleaned = trimmed.replace(/\.git$/, "").replace(/\/$/, "");
    const match = cleaned.match(/github\.com[/:]([\w.-]+)\/([\w.-]+)/);
    if (!match) return null;
    return { owner: match[1], repo: match[2] };
  } catch {
    return null;
  }
}

function isNonNegFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Fetch JSON and HTTP status from GitHub API with PAT token if available */
async function ghFetchDetailed(path) {
  const localToken = typeof localStorage !== "undefined" ? localStorage.getItem("repomedic_pat") : null;
  const envToken = import.meta?.env?.VITE_GITHUB_TOKEN;
  const token = localToken || envToken;

  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  if (token && token.trim()) {
    headers["Authorization"] = `Bearer ${token.trim()}`;
  }

  const res = await fetch(`${BASE}${path}`, { headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new GHError(res.status, err.message || res.statusText, path);
  }
  if (res.status === 202 || res.status === 204) {
    return { status: res.status, data: null };
  }
  const data = await res.json();
  return { status: res.status, data };
}

export class GHError extends Error {
  constructor(status, message, path) {
    super(message);
    this.status = status;
    this.path   = path;
    this.name   = "GHError";
  }
}

/** ── Main fetcher: gathers everything in parallel ── */
export async function analyzeRepo(owner, repo) {
  // Fire all parallel requests
  const [info, languages, contributors, commits, activity, readmeRaw] =
    await Promise.allSettled([
      ghFetchDetailed(`/repos/${owner}/${repo}`),
      ghFetchDetailed(`/repos/${owner}/${repo}/languages`),
      ghFetchDetailed(`/repos/${owner}/${repo}/contributors?per_page=5&anon=1`),
      ghFetchDetailed(`/repos/${owner}/${repo}/commits?per_page=1`),
      ghFetchDetailed(`/repos/${owner}/${repo}/stats/commit_activity`),
      ghFetchDetailed(`/repos/${owner}/${repo}/readme`),
    ]);

  // core info is mandatory — rethrow if it failed
  if (info.status === "rejected") throw info.reason;
  if (info.value.status !== 200 || !isPlainObject(info.value.data)) {
    throw new GHError(info.value.status, "Unexpected repository metadata response", `/repos/${owner}/${repo}`);
  }

  const data = info.value.data;

  // README — decode base64 if present and distinguish 404 vs failure
  let readmeText = "";
  let readmeAvailability = "unavailable";
  if (readmeRaw.status === "fulfilled") {
    const rawContent = readmeRaw.value.data?.content;
    if (readmeRaw.value.status === 200 && typeof rawContent === "string") {
      try {
        readmeText = atob(rawContent.replace(/\n/g, ""));
        readmeAvailability = "available";
      } catch {
        readmeText = "";
        readmeAvailability = "unavailable";
      }
    }
  } else if (readmeRaw.reason instanceof GHError && readmeRaw.reason.status === 404) {
    readmeText = "";
    readmeAvailability = "missing_404";
  }

  // Languages map → array sorted by bytes
  const languagesAvailable =
    languages.status === "fulfilled" &&
    languages.value.status === 200 &&
    isPlainObject(languages.value.data);
  const langMap = languagesAvailable ? languages.value.data : {};
  const totalBytes = Object.values(langMap).reduce((a, b) => a + b, 0) || 1;
  const techStack = Object.entries(langMap)
    .sort((a, b) => b[1] - a[1])
    .map(([name, bytes]) => ({
      name,
      bytes,
      pct: Math.round((bytes / totalBytes) * 100),
    }));

  // Contributors
  const contributorList =
    contributors.status === "fulfilled" && Array.isArray(contributors.value.data)
      ? contributors.value.data
      : [];
  const totalContributors = data.subscribers_count ?? contributorList.length;

  // Last commit SHA short
  const lastCommitSha =
    commits.status === "fulfilled" &&
    Array.isArray(commits.value.data) &&
    commits.value.data[0]?.sha
      ? commits.value.data[0].sha.slice(0, 7)
      : null;

  // Weekly commit activity (last 12 weeks): HTTP 200 valid array (including []) = available; 202/204/error = unavailable
  let weeklyActivity = [];
  let commitActivityAvailability = "unavailable";
  if (
    activity.status === "fulfilled" &&
    activity.value.status === 200 &&
    Array.isArray(activity.value.data)
  ) {
    const validActivity = activity.value.data.every(
      (w) => isPlainObject(w) && isNonNegFinite(w.total)
    );
    if (validActivity) {
      commitActivityAvailability = "available";
      weeklyActivity = activity.value.data.slice(-12).map((w, i) => ({
        week: `W${i + 1}`,
        commits: w.total,
      }));
    }
  }

  // File tree: distinguish 409/non-truncated empty tree from 404/403/5xx/network errors
  let fileTree = [];
  let fileTreeAvailability = "unavailable";
  try {
    const treeRes = await ghFetchDetailed(
      `/repos/${owner}/${repo}/git/trees/HEAD?recursive=1`
    );
    const treeData = treeRes.data;
    if (treeRes.status === 200 && isPlainObject(treeData) && Array.isArray(treeData.tree)) {
      fileTree = treeData.tree;
      if (fileTree.length > 0) {
        fileTreeAvailability = "available";
      } else if (treeData.truncated === false) {
        fileTreeAvailability = "empty_repo";
      }
    }
  } catch (err) {
    fileTree = [];
    if (err instanceof GHError && err.status === 409) {
      fileTreeAvailability = "empty_repo";
    } else {
      fileTreeAvailability = "unavailable";
    }
  }

  const descriptionAvailable = data.description === null || typeof data.description === "string";
  const licenseAvailable = data.license === null || isPlainObject(data.license);
  const resolvedLicense =
    data.license === null
      ? "None"
      : isPlainObject(data.license)
        ? data.license.spdx_id || data.license.name || "NOASSERTION"
        : null;
  const topicsAvailable =
    Array.isArray(data.topics) &&
    data.topics.every((t) => typeof t === "string" && t.trim().length > 0);
  const homepageAvailable = data.homepage === null || typeof data.homepage === "string";

  const availability = {
    readme:         readmeAvailability,
    fileTree:       fileTreeAvailability,
    commitActivity: commitActivityAvailability,
    techStack:      languagesAvailable ? "available" : "unavailable",
    description:    descriptionAvailable ? "available" : "unavailable",
    license:        licenseAvailable ? "available" : "unavailable",
    topics:         topicsAvailable ? "available" : "unavailable",
    homepage:       homepageAvailable ? "available" : "unavailable",
    stars:          isNonNegFinite(data.stargazers_count) ? "available" : "unavailable",
    forks:          isNonNegFinite(data.forks_count) ? "available" : "unavailable",
    openIssues:     isNonNegFinite(data.open_issues_count) ? "available" : "unavailable",
    size:           isNonNegFinite(data.size) ? "available" : "unavailable",
    isFork:         typeof data.fork === "boolean" ? "available" : "unavailable",
    pushedAt:       typeof data.pushed_at === "string" && Number.isFinite(Date.parse(data.pushed_at)) ? "available" : "unavailable",
  };

  return {
    // Core
    owner,
    repo,
    repoName: data.full_name,
    repoUrl:  data.html_url,
    description: typeof data.description === "string" && data.description.trim() ? data.description : "No description provided.",
    stars:    data.stargazers_count,
    forks:    data.forks_count,
    openIssues: data.open_issues_count,
    watchers: data.watchers_count,
    language: data.language || "Unknown",
    license:  resolvedLicense,
    isPrivate: data.private,
    isFork:   data.fork,
    createdAt: data.created_at,
    updatedAt: data.updated_at,
    pushedAt:  data.pushed_at,
    defaultBranch: data.default_branch,
    size:     data.size, // KB
    topics:   topicsAvailable ? data.topics : [],
    homepage: typeof data.homepage === "string" && data.homepage.trim() ? data.homepage : null,

    // Owner
    ownerLogin:  data.owner.login,
    ownerAvatar: data.owner.avatar_url,
    ownerType:   data.owner.type, // "User" | "Organization"

    // Derived
    techStack,
    contributorList,
    totalContributors,
    lastCommitSha,
    weeklyActivity,
    fileTree,
    readmeText,
    availability,

    // Raw for extra use
    _raw: data,
  };
}
