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

function readHeader(headers, name) {
  if (!headers || typeof headers.get !== "function") return null;
  const val = headers.get(name);
  return typeof val === "string" ? val.trim() : null;
}

function parseNonNegInt(raw) {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseRetryAfterSeconds(raw, nowMs = Date.now()) {
  if (typeof raw !== "string" || raw.length === 0) return null;
  if (/^\d+$/.test(raw)) {
    const secs = Number.parseInt(raw, 10);
    return Number.isSafeInteger(secs) && secs >= 0 ? secs : null;
  }
  const dateMs = Date.parse(raw);
  if (!Number.isFinite(dateMs)) return null;
  return Math.max(0, Math.ceil((dateMs - nowMs) / 1000));
}

function extractRateLimit(headers, nowMs = Date.now()) {
  const limit = parseNonNegInt(readHeader(headers, "x-ratelimit-limit"));
  const remaining = parseNonNegInt(readHeader(headers, "x-ratelimit-remaining"));
  const resetSec = parseNonNegInt(readHeader(headers, "x-ratelimit-reset"));
  const resetAtMs = resetSec !== null ? resetSec * 1000 : null;
  const retryAfterSeconds = parseRetryAfterSeconds(readHeader(headers, "retry-after"), nowMs);
  return { limit, remaining, resetAtMs, retryAfterSeconds };
}

/** Classify GitHub API HTTP errors deterministically from status, headers, and message. */
export function classifyGitHubError(status, message = "", rateLimit = {}) {
  const msg = typeof message === "string" ? message : "";
  const { remaining = null } = rateLimit || {};
  const hasSecondaryMsg = /secondary rate limit|abuse detection/i.test(msg);
  const hasPrimaryMsg = !hasSecondaryMsg && /rate limit exceeded/i.test(msg);

  if (status === 401) return "unauthorized";
  if (status === 404) return "not_found";

  if (status === 403 || status === 429) {
    // 1. Secondary rate-limit responses are identified by their explicit error message.
    if (hasSecondaryMsg) {
      return "secondary_rate_limit";
    }
    // 2. x-ratelimit-remaining === 0 evidences primary quota exhaustion on either 403 or 429.
    if (remaining === 0) {
      return "rate_limit";
    }
    // 3. HTTP 429 without remaining === 0 and without explicit secondary text -> generic rate limit.
    if (status === 429) {
      return "rate_limit_unknown";
    }
    // 4. HTTP 403 with remaining > 0 rules out primary exhaustion:
    //    conflicting primary wording uses generic rate_limit_unknown; otherwise forbidden (preserving retry-after).
    if (remaining !== null && remaining > 0) {
      return hasPrimaryMsg ? "rate_limit_unknown" : "forbidden";
    }
    // 5. Headerless HTTP 403 fallback uses explicit primary rate-limit wording only.
    return hasPrimaryMsg ? "rate_limit" : "forbidden";
  }

  if (status >= 500) return "server_error";
  return "http_error";
}

function parseCommitActivityResponse(status, data) {
  if (status === 200 && Array.isArray(data)) {
    const valid = data.every((w) => isPlainObject(w) && isNonNegFinite(w.total));
    if (valid) {
      return {
        commitActivityStatus: "available",
        commitActivityDetail: "available",
        commitActivityAvailability: "available",
        weeklyActivity: data.slice(-12).map((w, i) => ({
          week: `W${i + 1}`,
          commits: w.total,
        })),
      };
    }
  }
  if (status === 202) {
    return {
      commitActivityStatus: "unavailable",
      commitActivityDetail: "computing_202",
      commitActivityAvailability: "unavailable",
      weeklyActivity: [],
    };
  }
  if (status === 204) {
    return {
      commitActivityStatus: "unavailable",
      commitActivityDetail: "no_content_204",
      commitActivityAvailability: "unavailable",
      weeklyActivity: [],
    };
  }
  return {
    commitActivityStatus: "unavailable",
    commitActivityDetail: "unavailable",
    commitActivityAvailability: "unavailable",
    weeklyActivity: [],
  };
}

const PAT_STORAGE_KEY = "repomedic_pat";
let latestRateLimit = null;
const rateLimitListeners = new Set();

function notifyRateLimit(snapshot) {
  rateLimitListeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch {
      // Ignore listener errors so API calls never fail due to UI subscribers.
    }
  });
}

function recordRateLimitSnapshot(rateLimit) {
  if (!rateLimit || (rateLimit.remaining === null && rateLimit.limit === null)) {
    return;
  }
  latestRateLimit = {
    limit: rateLimit.limit,
    remaining: rateLimit.remaining,
    resetAtMs: rateLimit.resetAtMs,
    retryAfterSeconds: rateLimit.retryAfterSeconds,
  };
  notifyRateLimit(latestRateLimit);
}

/** Return the most recently observed GitHub REST rate-limit headers (or null if none observed). */
export function getLatestRateLimit() {
  return latestRateLimit ? { ...latestRateLimit } : null;
}

/** Subscribe to live GitHub rate-limit header updates. Returns an unsubscribe function. */
export function subscribeRateLimit(listener) {
  if (typeof listener !== "function") return () => {};
  rateLimitListeners.add(listener);
  return () => {
    rateLimitListeners.delete(listener);
  };
}

/** Reset cached rate-limit state (primarily for isolated tests). */
export function resetLatestRateLimit() {
  latestRateLimit = null;
  notifyRateLimit(null);
}

function safeReadStorage(storage, key) {
  try {
    return storage ? storage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeWriteStorage(storage, key, value) {
  try {
    if (storage) storage.setItem(key, value);
  } catch {
    // Ignore storage quota/privacy-mode errors.
  }
}

function safeRemoveStorage(storage, key) {
  try {
    if (storage) storage.removeItem(key);
  } catch {
    // Ignore storage access errors.
  }
}

/** Inspect stored PAT across sessionStorage (preferred) and localStorage. */
export function getStoredPatInfo() {
  const sessionObj = typeof sessionStorage !== "undefined" ? sessionStorage : null;
  const localObj = typeof localStorage !== "undefined" ? localStorage : null;

  const sessionToken = safeReadStorage(sessionObj, PAT_STORAGE_KEY);
  if (typeof sessionToken === "string" && sessionToken.trim()) {
    return { token: sessionToken.trim(), storage: "session" };
  }

  const localToken = safeReadStorage(localObj, PAT_STORAGE_KEY);
  if (typeof localToken === "string" && localToken.trim()) {
    return { token: localToken.trim(), storage: "local" };
  }

  return { token: null, storage: null };
}

/** Save PAT to sessionStorage ("session", default) or localStorage ("local"), clearing the other store. */
export function saveStoredPat(token, mode = "session") {
  const sessionObj = typeof sessionStorage !== "undefined" ? sessionStorage : null;
  const localObj = typeof localStorage !== "undefined" ? localStorage : null;
  const clean = typeof token === "string" ? token.trim() : "";

  safeRemoveStorage(sessionObj, PAT_STORAGE_KEY);
  safeRemoveStorage(localObj, PAT_STORAGE_KEY);

  if (!clean) {
    return { token: null, storage: null };
  }

  const targetStorage = mode === "local" ? "local" : "session";
  safeWriteStorage(targetStorage === "local" ? localObj : sessionObj, PAT_STORAGE_KEY, clean);
  return { token: clean, storage: targetStorage };
}

/** Clear PAT from both sessionStorage and localStorage. */
export function clearStoredPat() {
  const sessionObj = typeof sessionStorage !== "undefined" ? sessionStorage : null;
  const localObj = typeof localStorage !== "undefined" ? localStorage : null;
  safeRemoveStorage(sessionObj, PAT_STORAGE_KEY);
  safeRemoveStorage(localObj, PAT_STORAGE_KEY);
}

/** Fetch JSON and HTTP status from GitHub API with PAT token if available */
async function ghFetchDetailed(path, options = {}) {
  const storedPat = getStoredPatInfo().token;
  const envToken = import.meta?.env?.VITE_GITHUB_TOKEN;
  const token = storedPat || envToken;

  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  if (token && token.trim()) {
    headers["Authorization"] = `Bearer ${token.trim()}`;
  }

  const res = await fetch(`${BASE}${path}`, { headers });
  const rateLimit = extractRateLimit(res.headers, options.nowMs);
  recordRateLimitSnapshot(rateLimit);

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const rawMsg = typeof err?.message === "string" && err.message.trim() ? err.message.trim() : res.statusText || `HTTP ${res.status}`;
    const code = classifyGitHubError(res.status, rawMsg, rateLimit);
    throw new GHError(res.status, rawMsg, path, { code, rateLimit });
  }
  if (res.status === 202 || res.status === 204) {
    return { status: res.status, data: null };
  }
  const data = await res.json();
  return { status: res.status, data };
}

export class GHError extends Error {
  constructor(status, message, path, meta = {}) {
    super(message);
    this.status = status;
    this.path   = path;
    this.name   = "GHError";
    this.code   = meta.code || classifyGitHubError(status, message, meta.rateLimit);
    this.rateLimit = meta.rateLimit || {
      limit: null,
      remaining: null,
      resetAtMs: null,
      retryAfterSeconds: null,
    };
  }
}

/** Fetch weekly commit activity once for manual retry from UI (no auto-retry). */
export async function fetchCommitActivity(owner, repo) {
  const res = await ghFetchDetailed(`/repos/${owner}/${repo}/stats/commit_activity`);
  return {
    status: res.status,
    ...parseCommitActivityResponse(res.status, res.data),
  };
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

  // Weekly commit activity (last 12 weeks): HTTP 200 valid array = available; 202 = computing_202; 204/error = unavailable (0 auto-retries)
  const parsedActivity =
    activity.status === "fulfilled"
      ? parseCommitActivityResponse(activity.value.status, activity.value.data)
      : {
          commitActivityStatus: "unavailable",
          commitActivityDetail: "unavailable",
          commitActivityAvailability: "unavailable",
          weeklyActivity: [],
        };
  const { weeklyActivity, commitActivityStatus, commitActivityDetail, commitActivityAvailability } = parsedActivity;

  // File tree: distinguish complete vs truncated vs empty_repo vs unavailable (failed/ambiguous never marked complete)
  let fileTree = [];
  let fileTreeAvailability = "unavailable";
  let fileTreeState = "unavailable";
  let fileTreeTruncated = false;
  try {
    const treeRes = await ghFetchDetailed(
      `/repos/${owner}/${repo}/git/trees/HEAD?recursive=1`
    );
    const treeData = treeRes.data;
    if (treeRes.status === 200 && isPlainObject(treeData) && Array.isArray(treeData.tree)) {
      fileTree = treeData.tree;
      if (treeData.truncated === true) {
        fileTreeTruncated = true;
        fileTreeState = "truncated";
        fileTreeAvailability = fileTree.length > 0 ? "available" : "unavailable";
      } else if (treeData.truncated === false) {
        fileTreeState = "complete";
        fileTreeAvailability = fileTree.length > 0 ? "available" : "empty_repo";
      } else {
        fileTreeState = "unavailable";
        fileTreeAvailability = "unavailable";
      }
    }
  } catch (err) {
    fileTree = [];
    if (err instanceof GHError && err.status === 409) {
      fileTreeAvailability = "empty_repo";
      fileTreeState = "complete";
    } else {
      fileTreeAvailability = "unavailable";
      fileTreeState = "unavailable";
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
    commitActivityStatus,
    commitActivityDetail,
    fileTree,
    fileTreeState,
    fileTreeTruncated,
    readmeText,
    availability,

    // Raw for extra use
    _raw: data,
  };
}
