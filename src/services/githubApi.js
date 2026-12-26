import { fetchRepoLockfiles } from "./lockfiles.js";
import { MAINTENANCE_REQUEST_BUDGET } from "./maintenanceMetrics.js";

const BASE = "https://api.github.com";
export const CONTRIBUTORS_PER_PAGE = 100;
export const COMMITS_SAMPLE_PER_PAGE = 100;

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

function raceSignalAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    return Promise.reject(abortErr);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      reject(abortErr);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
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
export const DEFAULT_SCAN_REQUEST_BUDGET = 8;
export const OPTIONAL_REQUEST_CONCURRENCY = 3;
export const GITHUB_REQUEST_TIMEOUT_MS = 15000;
const MAX_ETAG_CACHE_ENTRIES = 200;

/**
 * Determine whether GitHub rate-limit quota is actively blocked right now.
 * Returns false once a known reset timestamp has passed.
 */
export function isRateLimitBlocked(rateLimit = latestRateLimit, nowMs = Date.now()) {
  if (!rateLimit || typeof rateLimit.remaining !== "number" || !Number.isFinite(rateLimit.remaining)) {
    return false;
  }
  if (rateLimit.remaining > 0) return false;
  if (typeof rateLimit.resetAtMs === "number" && Number.isFinite(rateLimit.resetAtMs)) {
    return nowMs < rateLimit.resetAtMs;
  }
  return true;
}

let latestRateLimit = null;
const rateLimitListeners = new Set();
const etagCache = new Map();
const knownPrivateRepos = new Set();
const knownPublicRepos = new Set();

function recordRepoVisibility(owner, repo, isPrivate) {
  const repoKey = `${String(owner).toLowerCase()}/${String(repo).toLowerCase()}`;
  if (isPrivate === true) {
    knownPrivateRepos.add(repoKey);
    knownPublicRepos.delete(repoKey);
  } else if (isPrivate === false) {
    knownPublicRepos.add(repoKey);
    knownPrivateRepos.delete(repoKey);
  }
}

function isPrivateOrNoStore(headers) {
  const cacheControl = readHeader(headers, "cache-control");
  return typeof cacheControl === "string" && /\b(?:private|no-store)\b/i.test(cacheControl);
}

function readEtagCacheEntry(cacheKey) {
  if (!etagCache.has(cacheKey)) return null;
  const entry = etagCache.get(cacheKey);
  etagCache.delete(cacheKey);
  etagCache.set(cacheKey, entry);
  return entry;
}

function writeEtagCacheEntry(cacheKey, entry) {
  if (etagCache.has(cacheKey)) {
    etagCache.delete(cacheKey);
  } else if (etagCache.size >= MAX_ETAG_CACHE_ENTRIES) {
    const oldestKey = etagCache.keys().next().value;
    if (oldestKey !== undefined) {
      etagCache.delete(oldestKey);
    }
  }
  etagCache.set(cacheKey, entry);
}

/** Clear in-memory ETag conditional-request cache. */
export function clearEtagCache() {
  etagCache.clear();
  knownPrivateRepos.clear();
  knownPublicRepos.clear();
}

/** Return current number of in-memory ETag entries (primarily for diagnostics/tests). */
export function getEtagCacheSize() {
  return etagCache.size;
}

function parsePaginationLink(linkHeader) {
  if (typeof linkHeader !== "string" || !linkHeader.trim()) {
    return { hasNext: false, lastPage: null, perPage: null };
  }
  let hasNext = false;
  let lastPage = null;
  let perPage = null;

  for (const part of linkHeader.split(",")) {
    const relMatch = part.match(/;\s*rel=["']?([^"';]+)["']?/i);
    if (!relMatch) continue;
    const rels = relMatch[1].trim().toLowerCase().split(/\s+/);
    if (rels.includes("next")) {
      hasNext = true;
    }
    if (rels.includes("last")) {
      const urlMatch = part.match(/<([^>]+)>/);
      const urlStr = urlMatch?.[1] || "";
      const pageMatch = urlStr.match(/[?&]page=(\d+)/i);
      if (pageMatch) {
        const parsed = Number.parseInt(pageMatch[1], 10);
        if (Number.isSafeInteger(parsed) && parsed >= 1) {
          lastPage = parsed;
        }
      }
      const perPageMatch = urlStr.match(/[?&]per_page=(\d+)/i);
      if (perPageMatch) {
        const parsedPerPage = Number.parseInt(perPageMatch[1], 10);
        if (Number.isSafeInteger(parsedPerPage) && parsedPerPage >= 1) {
          perPage = parsedPerPage;
        }
      }
    }
  }

  return { hasNext, lastPage, perPage };
}

/** Create a deterministic per-scan GitHub API request budget tracker. */
export function createRequestBudget(limit = DEFAULT_SCAN_REQUEST_BUDGET) {
  const normalizedLimit =
    typeof limit === "number" && Number.isFinite(limit) && limit >= 0
      ? Math.floor(limit)
      : DEFAULT_SCAN_REQUEST_BUDGET;

  let used = 0;
  let cacheHits304 = 0;
  let quotaExhausted = false;
  const skippedPaths = [];

  return {
    limit: normalizedLimit,
    canRequest() {
      return !quotaExhausted && used < normalizedLimit;
    },
    isQuotaExhausted() {
      return quotaExhausted;
    },
    remaining() {
      return Math.max(0, normalizedLimit - used);
    },
    tryConsume(path = "") {
      if (quotaExhausted) {
        skippedPaths.push({ path, reason: "rate_limit_exhausted" });
        return false;
      }
      if (used >= normalizedLimit) {
        skippedPaths.push({ path, reason: "budget_exhausted" });
        return false;
      }
      used += 1;
      return true;
    },
    recordCacheHit304() {
      cacheHits304 += 1;
    },
    markQuotaExhausted() {
      quotaExhausted = true;
    },
    snapshot() {
      return {
        limit: normalizedLimit,
        used,
        remaining: Math.max(0, normalizedLimit - used),
        cacheHits304,
        quotaExhausted,
        skippedCount: skippedPaths.length,
        skippedPaths: skippedPaths.map((item) => ({ ...item })),
      };
    },
  };
}

function isBudgetTracker(value) {
  return (
    isPlainObject(value) &&
    typeof value.tryConsume === "function" &&
    typeof value.snapshot === "function"
  );
}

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
  clearEtagCache();
  resetLatestRateLimit();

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
  clearEtagCache();
  resetLatestRateLimit();
}

function withRestoredLinkHeader(headers, cachedLink) {
  const currentLink = readHeader(headers, "link");
  if (currentLink || !cachedLink) return headers;
  return {
    get(name) {
      if (typeof name === "string" && name.toLowerCase() === "link") {
        return cachedLink;
      }
      return readHeader(headers, name);
    },
  };
}

/** Fetch JSON and HTTP status from GitHub API with PAT token, ETag, timeout, and budget tracking */
async function ghFetchDetailed(path, options = {}) {
  if (options.signal?.aborted) {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  const hasExplicitAuth = Object.prototype.hasOwnProperty.call(options, "authToken");
  const rawToken = hasExplicitAuth
    ? options.authToken
    : getStoredPatInfo().token || import.meta?.env?.VITE_GITHUB_TOKEN;
  const token = typeof rawToken === "string" ? rawToken.trim() : "";
  const hasAuth = Boolean(token);
  const bypassCache = options.bypassEtagCache === true;
  const cacheable = !bypassCache && options.cacheable !== false;
  const cacheKey = `${hasAuth ? "auth" : "anon"}:${path}`;
  const cachedEntry = cacheable ? readEtagCacheEntry(cacheKey) : null;

  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  if (hasAuth) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  if (cachedEntry?.etag) {
    headers["If-None-Match"] = cachedEntry.etag;
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : GITHUB_REQUEST_TIMEOUT_MS;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  let timedOut = false;
  let onExternalAbort = null;
  let timerId = null;
  let observedRateLimit = null;

  if (controller) {
    if (options.signal) {
      onExternalAbort = () => controller.abort();
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    timerId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  try {
    const fetchInit = controller ? { headers, signal: controller.signal } : { headers };
    const res = await fetch(`${BASE}${path}`, fetchInit);

    const rateLimit = extractRateLimit(res.headers, options.nowMs);
    observedRateLimit = rateLimit;
    if (!options.skipRateLimitPublish) {
      recordRateLimitSnapshot(rateLimit);
    }

    if (rateLimit.remaining === 0) {
      options.budget?.markQuotaExhausted?.();
    }

    if (res.status === 304) {
      if (cachedEntry && cacheable && !isPrivateOrNoStore(res.headers)) {
        const refreshedEtag = readHeader(res.headers, "etag") || cachedEntry.etag;
        const restoredLink = readHeader(res.headers, "link") ?? cachedEntry.link ?? null;
        writeEtagCacheEntry(cacheKey, {
          etag: refreshedEtag,
          data: cachedEntry.data,
          link: restoredLink,
        });
        options.budget?.recordCacheHit304?.();
        return {
          status: 200,
          httpStatus: 304,
          notModified: true,
          data: cachedEntry.data,
          headers: withRestoredLinkHeader(res.headers, restoredLink),
          rateLimit,
        };
      }
      etagCache.delete(cacheKey);
      throw new GHError(304, "Received 304 Not Modified without cached payload", path, {
        code: "http_error",
        rateLimit,
      });
    }

    if (!res.ok) {
      const err = await raceSignalAbort(res.json(), controller?.signal).catch((bodyErr) => {
        if (options.signal?.aborted || timedOut || bodyErr?.name === "AbortError") {
          throw bodyErr;
        }
        return {};
      });
      const rawMsg = typeof err?.message === "string" && err.message.trim() ? err.message.trim() : res.statusText || `HTTP ${res.status}`;
      const code = classifyGitHubError(res.status, rawMsg, rateLimit);
      if (code === "rate_limit" || code === "secondary_rate_limit" || code === "rate_limit_unknown") {
        options.budget?.markQuotaExhausted?.();
      } else if (!bypassCache && (res.status === 401 || res.status === 403 || res.status === 404)) {
        // Preserve valid ETag entries on rate-limit 403s; evict only on auth/permission denial or 404
        etagCache.delete(cacheKey);
      }
      throw new GHError(res.status, rawMsg, path, { code, rateLimit });
    }
    if (res.status === 202 || res.status === 204) {
      return { status: res.status, httpStatus: res.status, notModified: false, data: null, headers: res.headers, rateLimit };
    }
    const data = await raceSignalAbort(res.json(), controller?.signal);
    const etag = readHeader(res.headers, "etag");
    const canStore =
      cacheable &&
      typeof etag === "string" &&
      etag.length > 0 &&
      !isPrivateOrNoStore(res.headers) &&
      (!options.shouldCacheData || options.shouldCacheData(data));

    if (canStore) {
      writeEtagCacheEntry(cacheKey, {
        etag,
        data,
        link: readHeader(res.headers, "link"),
      });
    } else if (!bypassCache && options.shouldCacheData && !options.shouldCacheData(data)) {
      etagCache.delete(cacheKey);
    }

    return { status: res.status, httpStatus: res.status, notModified: false, data, headers: res.headers, rateLimit };
  } catch (err) {
    if (options.signal?.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    if (timedOut) {
      throw new GHError(
        408,
        `GitHub API request timed out after ${Math.round(timeoutMs / 1000)}s.`,
        path,
        { code: "timeout", rateLimit: observedRateLimit || undefined }
      );
    }
    throw err;
  } finally {
    if (timerId !== null) clearTimeout(timerId);
    if (options.signal && onExternalAbort) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
  }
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
export async function fetchCommitActivity(owner, repo, options = {}) {
  const path = `/repos/${owner}/${repo}/stats/commit_activity`;
  const repoKey = `${String(owner).toLowerCase()}/${String(repo).toLowerCase()}`;
  const hasExplicitAuth = Object.prototype.hasOwnProperty.call(options, "authToken");
  const rawToken = hasExplicitAuth
    ? options.authToken
    : getStoredPatInfo().token || import.meta?.env?.VITE_GITHUB_TOKEN;
  const hasAuth = Boolean(typeof rawToken === "string" && rawToken.trim());
  const defaultCacheable =
    !options.bypassEtagCache &&
    !knownPrivateRepos.has(repoKey) &&
    (!hasAuth || knownPublicRepos.has(repoKey));
  const cacheable = options.bypassEtagCache
    ? false
    : options.cacheable !== undefined
      ? Boolean(options.cacheable)
      : defaultCacheable;

  const budget = isBudgetTracker(options.budget) ? options.budget : null;
  if (budget && !options.skipRateLimitPublish && isRateLimitBlocked(latestRateLimit, options.nowMs)) {
    budget.markQuotaExhausted();
  }
  if (budget && !budget.tryConsume(path)) {
    const quotaExhausted = Boolean(
      typeof budget.isQuotaExhausted === "function"
        ? budget.isQuotaExhausted()
        : budget.snapshot()?.quotaExhausted
    );
    return {
      status: 0,
      commitActivityStatus: "unavailable",
      commitActivityDetail: "unavailable",
      commitActivityAvailability: "unavailable",
      weeklyActivity: [],
      skippedByBudget: true,
      skipReason: quotaExhausted ? "rate_limit_exhausted" : "budget_exhausted",
      quotaExhausted,
    };
  }

  const res = await ghFetchDetailed(path, {
    ...options,
    budget,
    cacheable,
    shouldCacheData: (d) => Array.isArray(d),
  });
  return {
    status: res.status,
    notModified: Boolean(res.notModified),
    rateLimit: res.rateLimit,
    ...parseCommitActivityResponse(res.status, res.data),
  };
}

/** ── Main fetcher: gathers everything in parallel within request budget ── */
export async function analyzeRepo(owner, repo, options = {}) {
  const budget = isBudgetTracker(options.budget)
    ? options.budget
    : createRequestBudget(options.requestBudget);

  const repoPath = `/repos/${owner}/${repo}`;
  if (!budget.tryConsume(repoPath)) {
    const quotaExhausted = Boolean(
      typeof budget.isQuotaExhausted === "function"
        ? budget.isQuotaExhausted()
        : budget.snapshot()?.quotaExhausted
    );
    if (quotaExhausted) {
      throw new GHError(
        429,
        "GitHub API rate limit exhausted; skipping further requests.",
        repoPath,
        { code: "rate_limit", rateLimit: getLatestRateLimit() || undefined }
      );
    }
    throw new GHError(
      0,
      "GitHub API request budget exhausted before fetching repository metadata.",
      repoPath,
      { code: "budget_exhausted" }
    );
  }

  const sharedFetchOpts = {
    ...(Object.prototype.hasOwnProperty.call(options, "authToken") ? { authToken: options.authToken } : {}),
    ...(options.bypassEtagCache ? { bypassEtagCache: true } : {}),
    ...(options.skipRateLimitPublish ? { skipRateLimitPublish: true } : {}),
  };

  // Fetch core repository metadata first so 404/rate-limit/private checks avoid wasted sub-requests
  const infoRes = await ghFetchDetailed(repoPath, {
    ...sharedFetchOpts,
    nowMs: options.nowMs,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    budget,
    cacheable: !options.bypassEtagCache,
    shouldCacheData: (repoData) => isPlainObject(repoData) && repoData.private === false,
  });
  if (infoRes.status !== 200 || !isPlainObject(infoRes.data)) {
    throw new GHError(infoRes.status, "Unexpected repository metadata response", repoPath);
  }

  const data = infoRes.data;
  recordRepoVisibility(owner, repo, data.private);
  if (options.rejectPrivate === true && data.private === true) {
    throw new GHError(
      403,
      "Private repositories cannot be analyzed via server-side AI explanation.",
      repoPath,
      { code: "private_repo_unsupported", rateLimit: infoRes.rateLimit }
    );
  }
  const allowSubCache = !options.bypassEtagCache && data.private === false;

  // Priority order ensures highest-signal diagnostics run first with bounded concurrency (3)
  const treePath = `/repos/${owner}/${repo}/git/trees/HEAD?recursive=1`;
  const readmePath = `/repos/${owner}/${repo}/readme`;
  const languagesPath = `/repos/${owner}/${repo}/languages`;
  const activityPath = `/repos/${owner}/${repo}/stats/commit_activity`;
  const contributorsPath = `/repos/${owner}/${repo}/contributors?per_page=${CONTRIBUTORS_PER_PAGE}&anon=1`;
  const commitsPath = `/repos/${owner}/${repo}/commits?per_page=${COMMITS_SAMPLE_PER_PAGE}`;

  const optionalPaths = [
    treePath,
    readmePath,
    languagesPath,
    activityPath,
    contributorsPath,
    commitsPath,
  ];
  const concurrency =
    typeof options.concurrency === "number" && Number.isFinite(options.concurrency) && options.concurrency >= 1
      ? Math.floor(options.concurrency)
      : OPTIONAL_REQUEST_CONCURRENCY;
  const optionalResults = new Array(optionalPaths.length);
  let nextIdx = 0;

  async function optionalWorker() {
    while (nextIdx < optionalPaths.length) {
      const idx = nextIdx;
      nextIdx += 1;
      const path = optionalPaths[idx];
      if (options.signal?.aborted) {
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      if (!budget.tryConsume(path)) {
        const reason =
          typeof budget.isQuotaExhausted === "function" && budget.isQuotaExhausted()
            ? "rate_limit_exhausted"
            : "budget_exhausted";
        optionalResults[idx] = { status: "fulfilled", value: { skipped: true, reason, path } };
        continue;
      }
      try {
        const value = await ghFetchDetailed(path, {
          ...sharedFetchOpts,
          nowMs: options.nowMs,
          timeoutMs: options.timeoutMs,
          signal: options.signal,
          budget,
          cacheable: allowSubCache,
        });
        optionalResults[idx] = { status: "fulfilled", value };
      } catch (reason) {
        if (reason?.name === "AbortError" || options.signal?.aborted) {
          throw reason;
        }
        optionalResults[idx] = { status: "rejected", reason };
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, optionalPaths.length) }, () => optionalWorker())
  );

  const [treeSettled, readmeRaw, languages, activity, contributors, commits] = optionalResults;

  // README — decode base64 if present and distinguish 404 vs failure
  let readmeText = "";
  let readmeAvailability = "unavailable";
  if (readmeRaw.status === "fulfilled" && !readmeRaw.value.skipped) {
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
  } else if (readmeRaw.status === "rejected" && readmeRaw.reason instanceof GHError && readmeRaw.reason.status === 404) {
    readmeText = "";
    readmeAvailability = "missing_404";
  }

  // Languages map → array sorted by bytes
  const languagesAvailable =
    languages.status === "fulfilled" &&
    !languages.value.skipped &&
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

  // Contributors — derive exact count from array + pagination Link header (never subscribers_count)
  let contributorList = [];
  let totalContributors = null;
  let contributorsAvailability = "unavailable";
  let contributorCountDetail = "unavailable";
  let contributorsHasNext = false;

  if (contributors.status === "fulfilled") {
    if (contributors.value.skipped) {
      contributorCountDetail = contributors.value.reason || "budget_exhausted";
    } else if (contributors.value.status === 200 && Array.isArray(contributors.value.data)) {
      contributorList = contributors.value.data;
      const linkInfo = parsePaginationLink(readHeader(contributors.value.headers, "link"));
      contributorsHasNext = linkInfo.hasNext || (linkInfo.lastPage !== null && linkInfo.lastPage > 1);

      if (!linkInfo.hasNext && (linkInfo.lastPage === null || linkInfo.lastPage === 1)) {
        totalContributors = contributorList.length;
        contributorsAvailability = "available";
        contributorCountDetail = "exact";
      } else if (linkInfo.lastPage !== null && linkInfo.lastPage > 1) {
        const pageSize = linkInfo.perPage || CONTRIBUTORS_PER_PAGE;
        const lastPagePath = `/repos/${owner}/${repo}/contributors?per_page=${pageSize}&anon=1&page=${linkInfo.lastPage}`;
        if (budget.tryConsume(lastPagePath)) {
          try {
            const lastRes = await ghFetchDetailed(lastPagePath, {
              ...sharedFetchOpts,
              nowMs: options.nowMs,
              timeoutMs: options.timeoutMs,
              signal: options.signal,
              budget,
              cacheable: allowSubCache,
            });
            if (lastRes.status === 200 && Array.isArray(lastRes.data) && lastRes.data.length > 0) {
              totalContributors = (linkInfo.lastPage - 1) * pageSize + lastRes.data.length;
              contributorsAvailability = "available";
              contributorCountDetail = "exact_paginated";
            } else {
              contributorCountDetail = "paginated_unavailable";
            }
          } catch {
            contributorCountDetail = "paginated_unavailable";
          }
        } else {
          contributorCountDetail =
            typeof budget.isQuotaExhausted === "function" && budget.isQuotaExhausted()
              ? "rate_limit_exhausted"
              : "budget_exhausted";
        }
      } else {
        contributorCountDetail = "paginated_unavailable";
      }
    }
  }

  // Preserve full commit SHA and retain recent commit list for author concentration sampling
  const commitsAvailable =
    commits.status === "fulfilled" &&
    !commits.value.skipped &&
    commits.value.status === 200 &&
    Array.isArray(commits.value.data);
  const recentCommits = commitsAvailable ? commits.value.data : [];
  const rawCommitSha = recentCommits[0]?.sha ?? null;
  const lastCommitSha =
    typeof rawCommitSha === "string" && rawCommitSha.trim() ? rawCommitSha.trim() : null;

  // Weekly commit activity (last 12 weeks): HTTP 200 valid array = available; 202 = computing_202; 204/error = unavailable (0 auto-retries)
  const commitActivitySkipReason =
    activity.status === "fulfilled" && activity.value?.skipped ? activity.value.reason || "budget_exhausted" : null;
  const parsedActivity =
    activity.status === "fulfilled" && !activity.value.skipped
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
  if (treeSettled.status === "fulfilled" && !treeSettled.value.skipped) {
    const treeRes = treeSettled.value;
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
  } else if (
    treeSettled.status === "rejected" &&
    treeSettled.reason instanceof GHError &&
    treeSettled.reason.status === 409
  ) {
    fileTree = [];
    fileTreeAvailability = "empty_repo";
    fileTreeState = "complete";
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

  // Bounded raw.githubusercontent.com lockfile ingestion (0 api.github.com budget calls)
  const dependencyInventory = await fetchRepoLockfiles({
    owner,
    repo,
    lastCommitSha,
    defaultBranch: data.default_branch,
    fileTree,
    fileTreeState,
    isPrivate: data.private,
    maxBytes: options.maxLockfileBytes,
    maxFiles: options.maxLockfileFiles,
    signal: options.signal,
    timeoutMs: options.lockfileTimeoutMs,
  });

  const availability = {
    readme:         readmeAvailability,
    fileTree:       fileTreeAvailability,
    commitActivity: commitActivityAvailability,
    contributors:   contributorsAvailability,
    recentCommits:  commitsAvailable ? "available" : "unavailable",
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

  const fetchedAtMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();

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
    contributorCountDetail,
    contributorsHasNext,
    recentCommits,
    lastCommitSha,
    weeklyActivity,
    commitActivityStatus,
    commitActivityDetail,
    commitActivitySkipReason,
    fileTree,
    fileTreeState,
    fileTreeTruncated,
    readmeText,
    availability,
    requestBudget: budget.snapshot(),
    dependencyInventory,
    fetchedAtMs,

    // Raw for extra use
    _raw: data,
  };
}

/**
 * Fetch optional M1.3 maintenance endpoints on demand with a dedicated 5-request budget,
 * real GitHub quota enforcement, ETag caching, and immediate rate-limit halting.
 */
export async function fetchMaintenanceDetails(owner, repo, options = {}) {
  if (options.signal?.aborted) {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }
  const fetchedAtMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const budget = isBudgetTracker(options.budget)
    ? options.budget
    : createRequestBudget(options.requestBudget ?? MAINTENANCE_REQUEST_BUDGET);

  const repoKey = `${String(owner).toLowerCase()}/${String(repo).toLowerCase()}`;
  const hasExplicitAuth = Object.prototype.hasOwnProperty.call(options, "authToken");
  const rawToken = hasExplicitAuth
    ? options.authToken
    : getStoredPatInfo().token || import.meta?.env?.VITE_GITHUB_TOKEN;
  const hasAuth = Boolean(typeof rawToken === "string" && rawToken.trim());
  const cacheable =
    options.bypassEtagCache || options.isPrivate === true
      ? false
      : !knownPrivateRepos.has(repoKey) && (!hasAuth || knownPublicRepos.has(repoKey));

  const zeroOpenConfirmed =
    options.openIssuesAvailable === true && options.openIssues === 0;

  const plan = [
    {
      key: "closedPulls",
      path: `/repos/${owner}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=50`,
      expectType: "array",
    },
    {
      key: "closedIssues",
      path: `/repos/${owner}/${repo}/issues?state=closed&sort=updated&direction=desc&per_page=50`,
      expectType: "array",
    },
    {
      key: "openIssues",
      path: `/repos/${owner}/${repo}/issues?state=open&sort=updated&direction=asc&per_page=50`,
      expectType: "array",
      skipReason: zeroOpenConfirmed ? "zero_open_issues_confirmed" : null,
    },
    {
      key: "releases",
      path: `/repos/${owner}/${repo}/releases?per_page=20`,
      expectType: "array",
    },
    {
      key: "communityProfile",
      path: `/repos/${owner}/${repo}/community/profile`,
      expectType: "object",
    },
  ];

  const endpoints = {};
  let succeededCount = 0;
  let errorCount = 0;
  let detailsError = null;

  const fillRemaining = (startIdx, reason) => {
    for (let k = startIdx; k < plan.length; k += 1) {
      const rem = plan[k];
      if (!endpoints[rem.key]) {
        endpoints[rem.key] = {
          status: "unavailable",
          reason: rem.skipReason || reason,
          data: rem.skipReason ? [] : null,
          hasNext: false,
        };
      }
    }
  };

  const checkGlobalRateLimit = !options.skipRateLimitPublish;
  if ((checkGlobalRateLimit && isRateLimitBlocked(latestRateLimit, fetchedAtMs)) || budget.isQuotaExhausted?.()) {
    budget.markQuotaExhausted();
    fillRemaining(0, "rate_limit_exhausted");
    return {
      detailsStatus: "failed",
      detailsError: "GitHub API rate limit exhausted (0 remaining). Wait for reset or add a Personal Access Token.",
      fetchedAtMs,
      endpoints,
      budget: budget.snapshot(),
    };
  }

  for (let i = 0; i < plan.length; i += 1) {
    const step = plan[i];
    if (step.skipReason) {
      endpoints[step.key] = {
        status: "available",
        reason: step.skipReason,
        data: [],
        hasNext: false,
      };
      succeededCount += 1;
      continue;
    }

    if ((checkGlobalRateLimit && isRateLimitBlocked(latestRateLimit, fetchedAtMs)) || budget.isQuotaExhausted?.()) {
      budget.markQuotaExhausted();
      detailsError = "Stopped remaining maintenance requests after GitHub rate limit reached zero.";
      fillRemaining(i, "rate_limit_exhausted");
      errorCount += plan.length - i;
      break;
    }

    if (!budget.tryConsume(step.path)) {
      const reason = budget.isQuotaExhausted?.() ? "rate_limit_exhausted" : "budget_exhausted";
      endpoints[step.key] = { status: "unavailable", reason, data: null, hasNext: false };
      errorCount += 1;
      if (reason === "rate_limit_exhausted") {
        fillRemaining(i + 1, "rate_limit_exhausted");
        errorCount += plan.length - (i + 1);
        break;
      }
      continue;
    }

    try {
      const res = await ghFetchDetailed(step.path, {
        ...(Object.prototype.hasOwnProperty.call(options, "authToken") ? { authToken: options.authToken } : {}),
        ...(options.bypassEtagCache ? { bypassEtagCache: true } : {}),
        ...(options.skipRateLimitPublish ? { skipRateLimitPublish: true } : {}),
        nowMs: fetchedAtMs,
        timeoutMs: options.timeoutMs,
        budget,
        cacheable,
        signal: options.signal,
      });

      const validShape =
        res.status === 200 &&
        (step.expectType === "array" ? Array.isArray(res.data) : isPlainObject(res.data));

      if (validShape) {
        const linkInfo = parsePaginationLink(readHeader(res.headers, "link"));
        endpoints[step.key] = {
          status: "available",
          reason: null,
          data: res.data,
          hasNext: linkInfo.hasNext || (linkInfo.lastPage !== null && linkInfo.lastPage > 1),
        };
        succeededCount += 1;
      } else {
        endpoints[step.key] = {
          status: "unavailable",
          reason: "fetch_failed",
          data: null,
          hasNext: false,
        };
        errorCount += 1;
      }

      if (res.rateLimit?.remaining === 0) {
        budget.markQuotaExhausted();
      }
    } catch (err) {
      if (err?.name === "AbortError" || options.signal?.aborted) {
        throw err;
      }

      if (
        err instanceof GHError &&
        (err.code === "rate_limit" ||
          err.code === "secondary_rate_limit" ||
          err.code === "rate_limit_unknown" ||
          err.rateLimit?.remaining === 0)
      ) {
        budget.markQuotaExhausted();
        detailsError = err.message || "GitHub rate limit reached while fetching maintenance metrics.";
        endpoints[step.key] = {
          status: "unavailable",
          reason: "rate_limit_exhausted",
          httpStatus: err.status ?? null,
          data: null,
          hasNext: false,
        };
        fillRemaining(i + 1, "rate_limit_exhausted");
        errorCount += plan.length - i;
        break;
      }

      if (err instanceof GHError && err.code === "unauthorized") {
        detailsError = err.message || "GitHub rejected authentication (401).";
        endpoints[step.key] = {
          status: "unavailable",
          reason: "unauthorized",
          httpStatus: err.status ?? 401,
          data: null,
          hasNext: false,
        };
        fillRemaining(i + 1, "unauthorized");
        errorCount += plan.length - i;
        break;
      }

      if (err instanceof GHError && step.key === "communityProfile" && err.status === 404) {
        endpoints[step.key] = {
          status: "unavailable",
          reason: "not_applicable_404",
          httpStatus: 404,
          data: null,
          hasNext: false,
        };
        continue;
      }

      endpoints[step.key] = {
        status: "unavailable",
        reason: "fetch_failed",
        httpStatus: err instanceof GHError ? err.status : null,
        data: null,
        hasNext: false,
      };
      errorCount += 1;
    }
  }

  let detailsStatus = "completed";
  if (succeededCount === 0) {
    detailsStatus = "failed";
    detailsError = detailsError || "Could not fetch maintenance metrics from GitHub.";
  } else if (errorCount > 0) {
    detailsStatus = "partial";
    detailsError = detailsError || "Some maintenance endpoints were unavailable.";
  }

  return {
    detailsStatus,
    detailsError,
    fetchedAtMs,
    endpoints,
    budget: budget.snapshot(),
  };
}
