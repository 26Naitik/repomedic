/**
 * RepoMedic M1.4 — OpenSSF Scorecard API Client
 * Fetches public project Scorecard evaluations from api.securityscorecards.dev
 * with strict schema validation, timeout/size limits, private-repo protection,
 * URL sanitization, and bounded in-memory LRU caching.
 * Never fabricates scores and never converts HTTP 404 or -1 checks into 0.
 */

export const SCORECARD_API_BASE = "https://api.securityscorecards.dev/projects/github.com";
export const SCORECARD_TIMEOUT_MS = 10000;
export const MAX_SCORECARD_RESPONSE_BYTES = 1 * 1024 * 1024;
export const MAX_SCORECARD_CACHE_ENTRIES = 100;
export const SCORECARD_CACHE_TTL_MS = 30 * 60 * 1000;

const scorecardCache = new Map();

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function utf8ByteLength(text) {
  if (typeof text !== "string") return 0;
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

function sanitizeHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    return headers.get(name) ?? headers.get(name.toLowerCase()) ?? null;
  }
  if (typeof headers === "object") {
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (String(k).toLowerCase() === target) {
        return v ?? null;
      }
    }
  }
  return null;
}

function round1(num) {
  return Math.round(num * 10) / 10;
}

/** Clear in-memory OpenSSF Scorecard cache (primarily for isolated tests). */
export function clearScorecardCache() {
  scorecardCache.clear();
}

/** Return current number of cached OpenSSF Scorecard entries. */
export function getScorecardCacheSize() {
  return scorecardCache.size;
}

function readScorecardCache(repoKey, nowMs) {
  if (!scorecardCache.has(repoKey)) return null;
  const entry = scorecardCache.get(repoKey);
  if (!entry || nowMs - entry.cachedAtMs > SCORECARD_CACHE_TTL_MS) {
    scorecardCache.delete(repoKey);
    return null;
  }
  scorecardCache.delete(repoKey);
  scorecardCache.set(repoKey, entry);
  return entry.result;
}

function writeScorecardCache(repoKey, nowMs, result) {
  if (!repoKey || !isPlainObject(result)) return;
  if (scorecardCache.has(repoKey)) {
    scorecardCache.delete(repoKey);
  } else if (scorecardCache.size >= MAX_SCORECARD_CACHE_ENTRIES) {
    const oldestKey = scorecardCache.keys().next().value;
    if (oldestKey !== undefined) {
      scorecardCache.delete(oldestKey);
    }
  }
  scorecardCache.set(repoKey, { cachedAtMs: nowMs, result });
}

function buildEmptyResult(overrides = {}) {
  return {
    status: "not_scored",
    reason: null,
    evidenceLevel: null,
    score: null,
    evaluatedChecks: 0,
    inconclusiveChecks: 0,
    totalChecks: 0,
    checks: [],
    date: null,
    indexedCommit: null,
    scorecardVersion: null,
    repoName: null,
    httpStatus: null,
    retryAfterSeconds: null,
    message: null,
    source: "openssf_scorecard",
    fetchedAt: null,
    ...overrides,
  };
}

/** Build the deterministic initial Scorecard state before async fetch completes. */
export function computeInitialScorecardState({ isPrivate = false } = {}) {
  if (isPrivate) {
    return buildEmptyResult({
      status: "not_scored",
      reason: "private_repo_skipped",
      message: "OpenSSF Scorecard lookup skipped for private repository.",
    });
  }
  return buildEmptyResult({
    status: "not_requested",
    reason: null,
    message: "OpenSSF Scorecard has not been fetched yet.",
  });
}

/**
 * Validate and normalize an OpenSSF Scorecard HTTP 200 payload.
 * Strictly preserves `score: -1` checks as `inconclusive` (never `0`) and rejects malformed payloads.
 */
export function normalizeScorecardPayload(rawPayload, { fetchedAt = null } = {}) {
  if (!isPlainObject(rawPayload) || !Array.isArray(rawPayload.checks) || rawPayload.checks.length === 0) {
    return buildEmptyResult({
      status: "unavailable",
      reason: "malformed_payload",
      message: "OpenSSF Scorecard returned an unexpected or empty check payload.",
      httpStatus: 200,
      fetchedAt,
    });
  }

  const normalizedChecks = [];
  let evaluatedChecks = 0;
  let inconclusiveChecks = 0;

  for (const item of rawPayload.checks) {
    if (!isPlainObject(item)) continue;
    const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : null;
    if (!name) continue;

    const rawScore = item.score;
    if (typeof rawScore !== "number" || !Number.isFinite(rawScore)) continue;

    const isInconclusive = rawScore === -1;
    const isValidScore = isInconclusive || (rawScore >= 0 && rawScore <= 10);
    if (!isValidScore) continue;

    const details = Array.isArray(item.details)
      ? item.details
          .filter((d) => typeof d === "string" && d.trim().length > 0)
          .map((d) => d.trim())
      : [];

    const reason =
      typeof item.reason === "string" && item.reason.trim() ? item.reason.trim() : null;
    const documentationUrl = sanitizeHttpUrl(item.documentation?.url);
    const shortDescription =
      typeof item.documentation?.short === "string" && item.documentation.short.trim()
        ? item.documentation.short.trim()
        : null;

    if (isInconclusive) {
      inconclusiveChecks += 1;
    } else {
      evaluatedChecks += 1;
    }

    normalizedChecks.push({
      name,
      score: isInconclusive ? null : round1(rawScore),
      rawScore: isInconclusive ? -1 : round1(rawScore),
      status: isInconclusive ? "inconclusive" : "verified",
      evidenceLevel: isInconclusive ? null : "VERIFIED",
      reason,
      details,
      documentationUrl,
      shortDescription,
    });
  }

  if (normalizedChecks.length === 0) {
    return buildEmptyResult({
      status: "unavailable",
      reason: "malformed_payload",
      message: "OpenSSF Scorecard checks did not match expected schema.",
      httpStatus: 200,
      fetchedAt,
    });
  }

  const date =
    typeof rawPayload.date === "string" && rawPayload.date.trim() ? rawPayload.date.trim() : null;
  const indexedCommit =
    typeof rawPayload.repo?.commit === "string" && rawPayload.repo.commit.trim()
      ? rawPayload.repo.commit.trim()
      : null;
  const repoName =
    typeof rawPayload.repo?.name === "string" && rawPayload.repo.name.trim()
      ? rawPayload.repo.name.trim()
      : null;
  const scorecardVersion =
    typeof rawPayload.scorecard?.version === "string" && rawPayload.scorecard.version.trim()
      ? rawPayload.scorecard.version.trim()
      : null;

  normalizedChecks.sort((a, b) => {
    if (a.status !== b.status) {
      return a.status === "verified" ? -1 : 1;
    }
    if (a.score !== null && b.score !== null && a.score !== b.score) {
      return a.score - b.score;
    }
    return a.name.localeCompare(b.name, "en");
  });

  if (evaluatedChecks === 0) {
    return buildEmptyResult({
      status: "unavailable",
      reason: "all_checks_inconclusive",
      evidenceLevel: null,
      score: null,
      evaluatedChecks: 0,
      inconclusiveChecks,
      totalChecks: normalizedChecks.length,
      checks: normalizedChecks,
      date,
      indexedCommit,
      scorecardVersion,
      repoName,
      httpStatus: 200,
      message: `All ${inconclusiveChecks} OpenSSF Scorecard checks returned inconclusive (-1).`,
      fetchedAt,
    });
  }

  const validOverallScore =
    typeof rawPayload.score === "number" &&
    Number.isFinite(rawPayload.score) &&
    rawPayload.score >= 0 &&
    rawPayload.score <= 10
      ? round1(rawPayload.score)
      : null;

  const isPartial = inconclusiveChecks > 0 || validOverallScore === null;

  return buildEmptyResult({
    status: isPartial ? "partial" : "completed",
    reason: isPartial
      ? inconclusiveChecks > 0
        ? "partial_inconclusive_checks"
        : "missing_overall_score"
      : null,
    evidenceLevel: "VERIFIED",
    score: validOverallScore,
    evaluatedChecks,
    inconclusiveChecks,
    totalChecks: normalizedChecks.length,
    checks: normalizedChecks,
    date,
    indexedCommit,
    scorecardVersion,
    repoName,
    httpStatus: 200,
    message: isPartial
      ? `${evaluatedChecks} of ${normalizedChecks.length} checks scored (${inconclusiveChecks} inconclusive).`
      : `Evaluated ${evaluatedChecks} OpenSSF Scorecard checks (VERIFIED).`,
    fetchedAt,
  });
}

/**
 * Fetch OpenSSF Scorecard for a public GitHub repository.
 * Enforces 10s timeout, 1 MB response cap, AbortSignal, and private-repo skip.
 * Never sends GitHub credentials and never consumes GitHub API budget.
 */
export async function fetchOpenSSFScorecard(owner, repo, options = {}) {
  if (options.signal?.aborted) {
    const err = new Error("Aborted");
    err.name = "AbortError";
    throw err;
  }

  const nowMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const fetchedAt = new Date(nowMs).toISOString();

  if (options.isPrivate === true) {
    return computeInitialScorecardState({ isPrivate: true });
  }

  const cleanOwner = typeof owner === "string" ? owner.trim() : "";
  const cleanRepo = typeof repo === "string" ? repo.trim() : "";
  if (!cleanOwner || !cleanRepo) {
    return buildEmptyResult({
      status: "unavailable",
      reason: "invalid_repository",
      message: "Invalid repository identifier for OpenSSF Scorecard lookup.",
      fetchedAt,
    });
  }

  const repoKey = `${cleanOwner.toLowerCase()}/${cleanRepo.toLowerCase()}`;
  if (!options.bypassCache) {
    const cached = readScorecardCache(repoKey, nowMs);
    if (cached) {
      return cached;
    }
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : SCORECARD_TIMEOUT_MS;

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  let timedOut = false;
  let onExternalAbort = null;
  let timerId = null;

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

  const targetUrl = `${SCORECARD_API_BASE}/${encodeURIComponent(cleanOwner)}/${encodeURIComponent(cleanRepo)}`;

  try {
    const fetchInit = {
      headers: { Accept: "application/json" },
      ...(controller ? { signal: controller.signal } : {}),
    };
    const res = await fetch(targetUrl, fetchInit);

    if (res.status === 404) {
      const notScored = buildEmptyResult({
        status: "not_scored",
        reason: "not_scored_404",
        httpStatus: 404,
        message: "Not scored yet — OpenSSF Scorecard has not indexed this repository.",
        fetchedAt,
      });
      writeScorecardCache(repoKey, nowMs, notScored);
      return notScored;
    }

    if (res.status === 429) {
      const rawRetryAfter = readHeader(res.headers, "retry-after");
      const parsedRetry = rawRetryAfter ? Number.parseInt(rawRetryAfter, 10) : NaN;
      return buildEmptyResult({
        status: "unavailable",
        reason: "rate_limited",
        httpStatus: 429,
        retryAfterSeconds: Number.isFinite(parsedRetry) && parsedRetry > 0 ? parsedRetry : null,
        message: "OpenSSF Scorecard API rate limit reached (HTTP 429). Try again later.",
        fetchedAt,
      });
    }

    if (!res.ok) {
      return buildEmptyResult({
        status: "unavailable",
        reason: res.status >= 500 ? "server_error" : "http_error",
        httpStatus: res.status,
        message: `OpenSSF Scorecard API returned HTTP ${res.status}.`,
        fetchedAt,
      });
    }

    const rawLength = readHeader(res.headers, "content-length");
    if (rawLength !== null) {
      const declaredBytes = Number.parseInt(rawLength, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_SCORECARD_RESPONSE_BYTES) {
        return buildEmptyResult({
          status: "unavailable",
          reason: "response_too_large",
          httpStatus: res.status,
          message: "OpenSSF Scorecard response exceeded the 1 MB size limit.",
          fetchedAt,
        });
      }
    }

    let rawText;
    if (typeof res.text === "function") {
      rawText = await res.text();
    } else if (typeof res.json === "function") {
      rawText = JSON.stringify(await res.json());
    } else {
      return buildEmptyResult({
        status: "unavailable",
        reason: "malformed_payload",
        httpStatus: res.status,
        message: "OpenSSF Scorecard response could not be read.",
        fetchedAt,
      });
    }

    if (utf8ByteLength(rawText) > MAX_SCORECARD_RESPONSE_BYTES) {
      return buildEmptyResult({
        status: "unavailable",
        reason: "response_too_large",
        httpStatus: res.status,
        message: "OpenSSF Scorecard response exceeded the 1 MB size limit.",
        fetchedAt,
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return buildEmptyResult({
        status: "unavailable",
        reason: "malformed_payload",
        httpStatus: res.status,
        message: "OpenSSF Scorecard returned invalid JSON.",
        fetchedAt,
      });
    }

    const normalized = normalizeScorecardPayload(parsed, { fetchedAt });
    if (normalized.status === "completed" || normalized.status === "partial") {
      writeScorecardCache(repoKey, nowMs, normalized);
    }
    return normalized;
  } catch (err) {
    if (options.signal?.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    if (timedOut || err?.name === "AbortError") {
      return buildEmptyResult({
        status: "unavailable",
        reason: "timeout",
        message: `OpenSSF Scorecard request timed out after ${Math.round(timeoutMs / 1000)}s.`,
        fetchedAt,
      });
    }
    return buildEmptyResult({
      status: "unavailable",
      reason: "network_error",
      message: "Network error while fetching OpenSSF Scorecard.",
      fetchedAt,
    });
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
    if (options.signal && onExternalAbort) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}
