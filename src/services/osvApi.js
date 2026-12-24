/**
 * RepoMedic M1.2 — OSV.dev Vulnerability Scanning Client
 * Queries exact pinned dependencies (`npm`, `PyPI`) against OSV `v1/querybatch`
 * and hydrates unique advisories via `GET /v1/vulns/{id}` with bounded concurrency and caching.
 * Never fabricates severity scores, fixed versions, or clean results on partial/failed scans.
 */

import { normalizePyPiName } from "./lockfiles.js";

export const OSV_QUERYBATCH_URL = "https://api.osv.dev/v1/querybatch";
export const OSV_VULN_URL_BASE = "https://api.osv.dev/v1/vulns";
export const MAX_OSV_BATCH_SIZE = 1000;
export const MAX_OSV_BATCHES = 5;
export const MAX_PAGINATION_ROUNDS = 3;
export const MAX_DETAIL_FETCHES = 100;
export const DETAIL_CONCURRENCY = 6;
export const OSV_REQUEST_TIMEOUT_MS = 12000;
export const MAX_OSV_RESPONSE_BYTES = 5 * 1024 * 1024;
export const MAX_OSV_CACHE_ENTRIES = 500;

const SUPPORTED_ECOSYSTEMS = new Set(["npm", "PyPI"]);
const SEVERITY_RANK = new Map([
  ["CRITICAL", 4],
  ["HIGH", 3],
  ["MEDIUM", 2],
  ["LOW", 1],
  ["UNKNOWN", 0],
]);

const osvVulnCache = new Map();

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

/** Clear in-memory OSV advisory cache (primarily for isolated tests). */
export function clearOsvCache() {
  osvVulnCache.clear();
}

/** Return current number of cached OSV vulnerability records. */
export function getOsvCacheSize() {
  return osvVulnCache.size;
}

function readOsvCache(vulnId, expectedModified) {
  if (!expectedModified || typeof expectedModified !== "string") return null;
  if (!osvVulnCache.has(vulnId)) return null;
  const entry = osvVulnCache.get(vulnId);
  if (entry.modified !== expectedModified) {
    osvVulnCache.delete(vulnId);
    return null;
  }
  osvVulnCache.delete(vulnId);
  osvVulnCache.set(vulnId, entry);
  return entry.vuln;
}

function writeOsvCache(vulnId, modified, vuln) {
  if (!vulnId || typeof modified !== "string" || !modified || !isPlainObject(vuln)) return;
  if (osvVulnCache.has(vulnId)) {
    osvVulnCache.delete(vulnId);
  } else if (osvVulnCache.size >= MAX_OSV_CACHE_ENTRIES) {
    const oldestKey = osvVulnCache.keys().next().value;
    if (oldestKey !== undefined) {
      osvVulnCache.delete(oldestKey);
    }
  }
  osvVulnCache.set(vulnId, { modified, vuln });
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

function mapQualitativeSeverity(raw) {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  if (upper === "CRITICAL") return "CRITICAL";
  if (upper === "HIGH") return "HIGH";
  if (upper === "MEDIUM" || upper === "MODERATE") return "MEDIUM";
  if (upper === "LOW") return "LOW";
  return null;
}

function mapNumericCvssToSeverity(score) {
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 10) {
    return null;
  }
  if (score >= 9.0) return "CRITICAL";
  if (score >= 7.0) return "HIGH";
  if (score >= 4.0) return "MEDIUM";
  if (score > 0) return "LOW";
  return "LOW";
}

function parseNumericCvssScore(rawScore) {
  if (typeof rawScore === "number" && Number.isFinite(rawScore) && rawScore >= 0 && rawScore <= 10) {
    return Math.round(rawScore * 10) / 10;
  }
  if (typeof rawScore === "string") {
    const trimmed = rawScore.trim();
    if (/^(?:10(?:\.0+)?|[0-9](?:\.[0-9]+)?)$/.test(trimmed)) {
      const parsed = Number.parseFloat(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 10) {
        return Math.round(parsed * 10) / 10;
      }
    }
  }
  return null;
}

function affectedMatchesPackage(affectedEntry, ecosystem, pkgName) {
  const pkg = affectedEntry?.package;
  if (!isPlainObject(pkg) || pkg.ecosystem !== ecosystem || typeof pkg.name !== "string") {
    return false;
  }
  if (ecosystem === "PyPI") {
    return normalizePyPiName(pkg.name) === normalizePyPiName(pkgName);
  }
  return pkg.name === pkgName;
}

function extractSeverityAndScore(vulnRecord, matchingAffected = []) {
  let cvssScore = null;
  let cvssVector = null;
  let qualitativeFromSeverityArray = null;
  let cvssType = null;

  const severityEntries = [];
  for (const aff of matchingAffected) {
    if (Array.isArray(aff?.severity)) {
      severityEntries.push(...aff.severity);
    }
  }
  if (Array.isArray(vulnRecord?.severity)) {
    severityEntries.push(...vulnRecord.severity);
  }

  for (const item of severityEntries) {
    if (!isPlainObject(item)) continue;
    const rawScore = item.score;
    const numeric = parseNumericCvssScore(rawScore);
    if (numeric !== null && cvssScore === null) {
      cvssScore = numeric;
      cvssType = typeof item.type === "string" ? item.type.toLowerCase() : "cvss";
    } else if (typeof rawScore === "string" && /^CVSS:/i.test(rawScore.trim()) && !cvssVector) {
      cvssVector = rawScore.trim();
    } else if (!qualitativeFromSeverityArray) {
      qualitativeFromSeverityArray = mapQualitativeSeverity(rawScore);
    }
  }

  if (cvssScore !== null) {
    const mapped = mapNumericCvssToSeverity(cvssScore);
    if (mapped) {
      return {
        severity: mapped,
        severitySource: cvssType || "cvss",
        cvssScore,
        cvssVector,
      };
    }
  }

  // Fallback to advisory/package database_specific.severity if provided
  const dbCandidates = [
    ...matchingAffected.map((a) => a?.database_specific?.severity),
    vulnRecord?.database_specific?.severity,
    qualitativeFromSeverityArray,
  ];
  for (const candidate of dbCandidates) {
    const mapped = mapQualitativeSeverity(candidate);
    if (mapped) {
      return {
        severity: mapped,
        severitySource: "database_specific",
        cvssScore: null,
        cvssVector,
      };
    }
  }

  return {
    severity: "UNKNOWN",
    severitySource: "unknown",
    cvssScore: null,
    cvssVector,
  };
}

function extractAffectedAndFixed(vulnRecord, ecosystem, pkgName) {
  const affectedList = Array.isArray(vulnRecord?.affected) ? vulnRecord.affected : [];
  const matchingAffected = affectedList.filter((aff) =>
    affectedMatchesPackage(aff, ecosystem, pkgName)
  );
  // If OSV record omitted package names in affected[], avoid pulling another package's ranges
  const affectedRanges = [];
  const fixedSet = new Set();

  for (const aff of matchingAffected) {
    if (!Array.isArray(aff?.ranges)) continue;
    for (const range of aff.ranges) {
      if (!isPlainObject(range) || !Array.isArray(range.events)) continue;
      const rangeType = typeof range.type === "string" ? range.type : "ECOSYSTEM";
      let currentRange = null;

      for (const evt of range.events) {
        if (!isPlainObject(evt)) continue;
        if (typeof evt.introduced === "string" && evt.introduced.trim()) {
          if (currentRange) {
            affectedRanges.push(currentRange);
          }
          currentRange = {
            type: rangeType,
            introduced: evt.introduced.trim(),
            fixed: null,
            lastAffected: null,
          };
        }
        if (typeof evt.last_affected === "string" && evt.last_affected.trim()) {
          if (!currentRange) {
            currentRange = {
              type: rangeType,
              introduced: null,
              fixed: null,
              lastAffected: null,
            };
          }
          currentRange.lastAffected = evt.last_affected.trim();
        }
        if (typeof evt.fixed === "string" && evt.fixed.trim()) {
          const fixedVer = evt.fixed.trim();
          fixedSet.add(fixedVer);
          if (!currentRange) {
            currentRange = {
              type: rangeType,
              introduced: null,
              fixed: fixedVer,
              lastAffected: null,
            };
          } else {
            currentRange.fixed = fixedVer;
          }
          affectedRanges.push(currentRange);
          currentRange = null;
        }
      }

      if (currentRange) {
        affectedRanges.push(currentRange);
      }
    }
  }

  return {
    matchingAffected,
    affectedRanges,
    fixedVersions: [...fixedSet],
  };
}

/**
 * Deduplicate scannable dependencies into OSV `querybatch` payloads (`npm` / `PyPI` exact versions only).
 */
export function buildOsvQueries(scannableDependencies = []) {
  if (!Array.isArray(scannableDependencies)) {
    return { queries: [], dependencies: [] };
  }

  const dedup = new Map();
  const queries = [];
  const dependencies = [];

  for (const dep of scannableDependencies) {
    if (
      !dep ||
      !SUPPORTED_ECOSYSTEMS.has(dep.ecosystem) ||
      typeof dep.name !== "string" ||
      !dep.name.trim() ||
      typeof dep.version !== "string" ||
      !dep.version.trim()
    ) {
      continue;
    }

    const name = dep.ecosystem === "PyPI" ? normalizePyPiName(dep.name) : dep.name.trim();
    const version = dep.version.trim();
    const key = `${dep.ecosystem}\0${name}\0${version}`;

    if (dedup.has(key)) continue;
    dedup.set(key, true);

    queries.push({
      package: { ecosystem: dep.ecosystem, name },
      version,
    });
    dependencies.push({
      ...dep,
      name,
      version,
    });
  }

  return { queries, dependencies };
}

/**
 * Build an honest initial `vulnerabilityScan` state from M1.1 `dependencyInventory`
 * before or instead of making OSV network requests.
 */
export function computeInitialVulnerabilityScan(dependencyInventory) {
  const unpinnedPackages = dependencyInventory?.summary?.totalUnpinned ?? 0;

  if (!dependencyInventory || !isPlainObject(dependencyInventory)) {
    return {
      status: "not_scanned",
      reason: null,
      source: null,
      evidenceLevel: null,
      queriedPackages: 0,
      unpinnedPackages: 0,
      vulnerablePackagesCount: 0,
      advisoryCount: 0,
      batchCount: 0,
      detailSuccessCount: 0,
      detailFailureCount: 0,
      scannedAt: null,
      message: "Dependency inventory is not available yet.",
    };
  }

  if (dependencyInventory.status === "unavailable") {
    const msgByReason = {
      tree_unavailable: "Repository file tree could not be retrieved, so lockfiles could not be detected.",
      private_repo_unsupported: "Private repositories are not fetched via raw.githubusercontent.com in this version.",
      fetch_failed: "Detected lockfiles could not be downloaded from GitHub.",
      missing_ref: "No commit SHA or default branch reference was available to fetch lockfiles.",
    };
    return {
      status: "not_scanned",
      reason: dependencyInventory.reason || "tree_unavailable",
      source: null,
      evidenceLevel: null,
      queriedPackages: 0,
      unpinnedPackages,
      vulnerablePackagesCount: 0,
      advisoryCount: 0,
      batchCount: 0,
      detailSuccessCount: 0,
      detailFailureCount: 0,
      scannedAt: null,
      message:
        msgByReason[dependencyInventory.reason] ||
        "Dependency lockfiles were unavailable for scanning.",
    };
  }

  if (dependencyInventory.status === "no_lockfiles") {
    const hasManifests = (dependencyInventory.manifestOnlyFiles?.length ?? 0) > 0;
    const hasDeferred = (dependencyInventory.deferredLockfiles?.length ?? 0) > 0;
    return {
      status: "not_scanned",
      reason: "no_lockfiles",
      source: null,
      evidenceLevel: null,
      queriedPackages: 0,
      unpinnedPackages,
      vulnerablePackagesCount: 0,
      advisoryCount: 0,
      batchCount: 0,
      detailSuccessCount: 0,
      detailFailureCount: 0,
      scannedAt: null,
      message: hasManifests
        ? "Only manifest files without supported lockfiles were found. Manifest version ranges cannot be scanned reliably."
        : hasDeferred
          ? "Only deferred lockfile formats were found; M1.2 scans npm package-lock.json (v2/v3) and pinned Python requirements.txt."
          : "No supported lockfile (npm package-lock.json v2/v3 or Python requirements.txt) was detected.",
    };
  }

  const scannableCount = dependencyInventory.scannableDependencies?.length ?? 0;
  if (scannableCount === 0) {
    const reason =
      dependencyInventory.reason === "tree_truncated"
        ? "tree_truncated"
        : dependencyInventory.summary?.totalLockfilesParsed === 0 &&
            (dependencyInventory.files?.length ?? 0) > 0
          ? "lockfile_fetch_failed"
          : "no_scannable_dependencies";

    return {
      status: "not_scanned",
      reason,
      source: null,
      evidenceLevel: null,
      queriedPackages: 0,
      unpinnedPackages,
      vulnerablePackagesCount: 0,
      advisoryCount: 0,
      batchCount: 0,
      detailSuccessCount: 0,
      detailFailureCount: 0,
      scannedAt: null,
      message:
        reason === "tree_truncated"
          ? "Git file tree was truncated and no lockfile was found in the partial slice."
          : reason === "lockfile_fetch_failed"
            ? "Detected lockfiles could not be parsed (oversized, malformed, unsupported version, or fetch error)."
            : "Detected lockfiles contain no exact pinned dependencies (unpinned or non-registry entries cannot be reliably scanned).",
    };
  }

  return {
    status: "not_scanned",
    reason: null,
    source: null,
    evidenceLevel: null,
    queriedPackages: 0,
    unpinnedPackages,
    vulnerablePackagesCount: 0,
    advisoryCount: 0,
    batchCount: 0,
    detailSuccessCount: 0,
    detailFailureCount: 0,
    scannedAt: null,
    message: `Ready to scan ${scannableCount} exact lockfile dependencies via OSV.dev.`,
  };
}

async function fetchJsonBounded(
  url,
  init = {},
  { fetchFn = globalThis.fetch, signal = null, timeoutMs = OSV_REQUEST_TIMEOUT_MS } = {}
) {
  if (typeof fetchFn !== "function") {
    throw new Error("Fetch API is unavailable.");
  }
  if (signal?.aborted) {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  let timedOut = false;
  let timeoutId = null;

  const onExternalAbort = () => {
    controller?.abort();
  };
  if (signal && controller) {
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  if (controller && typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  try {
    const fetchInit = controller ? { ...init, signal: controller.signal } : init;
    const res = await fetchFn(url, fetchInit);
    if (!res.ok) {
      const err = new Error(`OSV API returned HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }

    const contentLength = res.headers?.get?.("content-length");
    if (typeof contentLength === "string" && /^\d+$/.test(contentLength.trim())) {
      if (Number.parseInt(contentLength.trim(), 10) > MAX_OSV_RESPONSE_BYTES) {
        throw new Error("OSV response exceeded maximum byte limit.");
      }
    }

    if (typeof res.text === "function") {
      const rawText = await res.text();
      if (utf8ByteLength(rawText) > MAX_OSV_RESPONSE_BYTES) {
        throw new Error("OSV response body exceeded maximum byte limit.");
      }
      return JSON.parse(rawText);
    }
    return await res.json();
  } catch (err) {
    if (timedOut) {
      const timeoutErr = new Error("OSV request timed out.");
      timeoutErr.name = "TimeoutError";
      throw timeoutErr;
    }
    if (signal?.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    throw err;
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
    if (signal && controller) {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

function normalizeOsvFinding(dep, vulnMatch, vulnDetailRecord) {
  const id = vulnMatch.id;
  const aliases = Array.isArray(vulnDetailRecord?.aliases)
    ? vulnDetailRecord.aliases.filter((a) => typeof a === "string" && a.trim()).map((a) => a.trim())
    : [];
  const allIds = [id, ...aliases];
  const cveIds = [...new Set(allIds.filter((val) => /^CVE-/i.test(val)))];
  const ghsaIds = [...new Set(allIds.filter((val) => /^GHSA-/i.test(val)))];

  const detailLoaded = isPlainObject(vulnDetailRecord);
  const { matchingAffected, affectedRanges, fixedVersions } = detailLoaded
    ? extractAffectedAndFixed(vulnDetailRecord, dep.ecosystem, dep.name)
    : { matchingAffected: [], affectedRanges: [], fixedVersions: [] };

  const { severity, severitySource, cvssScore, cvssVector } = detailLoaded
    ? extractSeverityAndScore(vulnDetailRecord, matchingAffected)
    : { severity: "UNKNOWN", severitySource: "unknown", cvssScore: null, cvssVector: null };

  const references = [];
  if (detailLoaded && Array.isArray(vulnDetailRecord.references)) {
    for (const ref of vulnDetailRecord.references) {
      if (!isPlainObject(ref)) continue;
      const safeUrl = sanitizeHttpUrl(ref.url);
      if (safeUrl) {
        references.push({
          type: typeof ref.type === "string" ? ref.type : "WEB",
          url: safeUrl,
        });
      }
      if (references.length >= 6) break;
    }
  }

  const rawSummary = detailLoaded && typeof vulnDetailRecord.summary === "string"
    ? vulnDetailRecord.summary.trim()
    : "";
  const rawDetails = detailLoaded && typeof vulnDetailRecord.details === "string"
    ? vulnDetailRecord.details.trim()
    : "";
  const advisoryUrl = `https://osv.dev/vulnerability/${encodeURIComponent(id)}`;

  return {
    findingKey: `${id}::${dep.ecosystem}::${dep.name}@${dep.version}`,
    id,
    aliases,
    cveIds,
    ghsaIds,
    summary: rawSummary || (rawDetails ? rawDetails.slice(0, 240) : null),
    details: rawDetails ? rawDetails.slice(0, 1200) : null,
    severity,
    severitySource,
    cvssScore,
    cvssVector,
    ecosystem: dep.ecosystem,
    package: dep.name,
    installedVersion: dep.version,
    isDirect: dep.isDirect ?? null,
    scope: dep.scope || "unknown",
    sourceFiles: [...(dep.sourceFiles || [])],
    packagePaths: [...(dep.packagePaths || [])],
    affectedRanges,
    fixedVersions,
    references,
    advisoryUrl,
    published:
      detailLoaded && typeof vulnDetailRecord.published === "string"
        ? vulnDetailRecord.published
        : null,
    modified:
      (detailLoaded && typeof vulnDetailRecord.modified === "string" ? vulnDetailRecord.modified : null) ||
      vulnMatch.modified ||
      null,
    detailStatus: detailLoaded ? "loaded" : "partial_detail_unavailable",
    evidenceLevel: "VERIFIED",
  };
}

/**
 * Scan M1.1 `dependencyInventory` against OSV.dev with batching, pagination,
 * bounded detail hydration, caching, and abort safety.
 */
export async function scanDependenciesWithOsv(dependencyInventory, options = {}) {
  const fetchFn = options.fetchFn || globalThis.fetch;
  const signal = options.signal || null;
  const nowMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const maxBatchSize =
    typeof options.maxBatchSize === "number" && options.maxBatchSize > 0
      ? Math.min(MAX_OSV_BATCH_SIZE, Math.floor(options.maxBatchSize))
      : MAX_OSV_BATCH_SIZE;
  const maxBatches =
    typeof options.maxBatches === "number" && options.maxBatches > 0
      ? Math.floor(options.maxBatches)
      : MAX_OSV_BATCHES;
  const maxPaginationRounds =
    typeof options.maxPaginationRounds === "number" && options.maxPaginationRounds >= 0
      ? Math.floor(options.maxPaginationRounds)
      : MAX_PAGINATION_ROUNDS;
  const maxDetailFetches =
    typeof options.maxDetailFetches === "number" && options.maxDetailFetches >= 0
      ? Math.floor(options.maxDetailFetches)
      : MAX_DETAIL_FETCHES;
  const detailConcurrency =
    typeof options.detailConcurrency === "number" && options.detailConcurrency > 0
      ? Math.floor(options.detailConcurrency)
      : DETAIL_CONCURRENCY;
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : OSV_REQUEST_TIMEOUT_MS;

  const initial = computeInitialVulnerabilityScan(dependencyInventory);
  const { queries, dependencies } = buildOsvQueries(dependencyInventory?.scannableDependencies);
  if (queries.length === 0) {
    return {
      vulnerabilityScan: initial,
      vulnerabilities: [],
    };
  }

  const maxQueriesAllowed = maxBatchSize * maxBatches;
  const maxBatchesCapped = queries.length > maxQueriesAllowed;
  const activeQueries = queries.slice(0, maxQueriesAllowed);
  const activeDeps = dependencies.slice(0, maxQueriesAllowed);

  const matchesByDepIdx = new Map();
  const vulnMetaById = new Map();
  const queriedDepIndices = new Set();
  let batchCount = 0;
  let paginationCapped = false;
  let partialBatchFailure = false;

  // Step 1: Initial querybatch chunks + per-item next_page_token pagination rounds
  let pending = activeQueries.map((query, idx) => ({ depIdx: idx, query }));
  let round = 0;

  while (pending.length > 0 && round <= maxPaginationRounds) {
    const nextPending = [];
    const roundChunks = [];
    for (let i = 0; i < pending.length; i += maxBatchSize) {
      roundChunks.push(pending.slice(i, i + maxBatchSize));
    }

    for (const chunk of roundChunks) {
      batchCount += 1;
      let batchJson;
      try {
        batchJson = await fetchJsonBounded(
          OSV_QUERYBATCH_URL,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ queries: chunk.map((item) => item.query) }),
          },
          { fetchFn, signal, timeoutMs }
        );
      } catch (err) {
        if (err?.name === "AbortError") throw err;
        // If the very first batch failed, no queries succeeded at all -> fail cleanly
        if (batchCount === 1) {
          return {
            vulnerabilityScan: {
              ...initial,
              status: "failed",
              reason: "osv_request_failed",
              source: "osv.dev",
              evidenceLevel: null,
              queriedPackages: 0,
              batchCount,
              scannedAt: new Date(nowMs).toISOString(),
              message: err?.message
                ? `OSV vulnerability query failed: ${err.message}`
                : "OSV vulnerability query failed.",
            },
            vulnerabilities: [],
          };
        }
        partialBatchFailure = true;
        continue;
      }

      if (!isPlainObject(batchJson) || !Array.isArray(batchJson.results) || batchJson.results.length !== chunk.length) {
        if (batchCount === 1) {
          return {
            vulnerabilityScan: {
              ...initial,
              status: "failed",
              reason: "osv_request_failed",
              source: "osv.dev",
              evidenceLevel: null,
              queriedPackages: 0,
              batchCount,
              scannedAt: new Date(nowMs).toISOString(),
              message: "OSV batch response did not match the expected query result count.",
            },
            vulnerabilities: [],
          };
        }
        partialBatchFailure = true;
        continue;
      }

      for (let j = 0; j < chunk.length; j += 1) {
        const resultItem = batchJson.results[j];
        const depIdx = chunk[j].depIdx;
        queriedDepIndices.add(depIdx);
        if (!isPlainObject(resultItem)) continue;

        const vulns = Array.isArray(resultItem.vulns) ? resultItem.vulns : [];
        for (const v of vulns) {
          if (!isPlainObject(v) || typeof v.id !== "string" || !v.id.trim()) continue;
          const vulnId = v.id.trim();
          const modified = typeof v.modified === "string" ? v.modified.trim() : null;

          if (!matchesByDepIdx.has(depIdx)) {
            matchesByDepIdx.set(depIdx, new Map());
          }
          const depVulns = matchesByDepIdx.get(depIdx);
          if (!depVulns.has(vulnId)) {
            depVulns.set(vulnId, { id: vulnId, modified });
          }

          const existingMeta = vulnMetaById.get(vulnId);
          const isDirectMatch = activeDeps[depIdx].isDirect === true;
          if (!existingMeta) {
            vulnMetaById.set(vulnId, { id: vulnId, modified, hasDirect: isDirectMatch });
          } else if (isDirectMatch) {
            existingMeta.hasDirect = true;
          }
        }

        if (typeof resultItem.next_page_token === "string" && resultItem.next_page_token.trim()) {
          if (round < maxPaginationRounds) {
            nextPending.push({
              depIdx,
              query: {
                ...chunk[j].query,
                page_token: resultItem.next_page_token.trim(),
              },
            });
          } else {
            paginationCapped = true;
          }
        }
      }
    }

    pending = nextPending;
    round += 1;
  }

  // Step 2: Hydrate unique vulnerability details via bounded GET /v1/vulns/{id} pool + cache
  const uniqueMetas = [...vulnMetaById.values()].sort((a, b) => {
    if (a.hasDirect !== b.hasDirect) return a.hasDirect ? -1 : 1;
    return a.id.localeCompare(b.id, "en");
  });

  const detailById = new Map();
  const uncachedToFetch = [];

  for (const meta of uniqueMetas) {
    const cached = readOsvCache(meta.id, meta.modified);
    if (cached) {
      detailById.set(meta.id, cached);
    } else {
      uncachedToFetch.push(meta);
    }
  }

  const detailCapReached = uncachedToFetch.length > maxDetailFetches;
  const fetchQueue = uncachedToFetch.slice(0, maxDetailFetches);
  let detailSuccessCount = detailById.size;
  let detailFailureCount = uncachedToFetch.length - fetchQueue.length;

  await runWithConcurrency(fetchQueue, detailConcurrency, async (meta) => {
    try {
      const detailJson = await fetchJsonBounded(
        `${OSV_VULN_URL_BASE}/${encodeURIComponent(meta.id)}`,
        { method: "GET" },
        { fetchFn, signal, timeoutMs }
      );
      if (isPlainObject(detailJson) && typeof detailJson.id === "string") {
        detailById.set(meta.id, detailJson);
        writeOsvCache(meta.id, meta.modified || detailJson.modified || "", detailJson);
        detailSuccessCount += 1;
      } else {
        detailFailureCount += 1;
      }
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      detailFailureCount += 1;
    }
  });

  // Step 3: Build normalized findings preserving verified batch matches even on detail failure
  const findings = [];
  for (const [depIdx, depVulnsMap] of matchesByDepIdx.entries()) {
    const dep = activeDeps[depIdx];
    for (const vulnMatch of depVulnsMap.values()) {
      const detailRecord = detailById.get(vulnMatch.id) || null;
      findings.push(normalizeOsvFinding(dep, vulnMatch, detailRecord));
    }
  }

  findings.sort((a, b) => {
    const rankDiff = (SEVERITY_RANK.get(b.severity) ?? 0) - (SEVERITY_RANK.get(a.severity) ?? 0);
    if (rankDiff !== 0) return rankDiff;
    if ((a.isDirect === true) !== (b.isDirect === true)) return a.isDirect === true ? -1 : 1;
    const pkgDiff = a.package.localeCompare(b.package, "en");
    if (pkgDiff !== 0) return pkgDiff;
    return a.id.localeCompare(b.id, "en");
  });

  const inventoryPartial = dependencyInventory.status === "partial";
  const isPartial =
    inventoryPartial ||
    maxBatchesCapped ||
    paginationCapped ||
    detailCapReached ||
    detailFailureCount > 0 ||
    partialBatchFailure;

  let partialReason = null;
  if (isPartial) {
    if (detailFailureCount > 0 || detailCapReached) partialReason = "partial_detail_failures";
    else if (paginationCapped) partialReason = "partial_pagination_capped";
    else if (maxBatchesCapped) partialReason = "max_batches_exceeded";
    else if (partialBatchFailure) partialReason = "osv_request_failed";
    else if (dependencyInventory.reason) partialReason = dependencyInventory.reason;
  }

  const vulnerablePackagesCount = matchesByDepIdx.size;
  const advisoryCount = findings.length;
  const queriedPackages = queriedDepIndices.size;

  let message;
  if (isPartial) {
    message = `Scanned ${queriedPackages} exact dependencies via OSV.dev with partial coverage (${advisoryCount} advisor${advisoryCount === 1 ? "y" : "ies"} found).`;
  } else if (advisoryCount === 0) {
    message = `0 known advisories in OSV for ${queriedPackages} parsed lockfile dependencies.`;
  } else {
    message = `Found ${advisoryCount} OSV advisor${advisoryCount === 1 ? "y" : "ies"} across ${vulnerablePackagesCount} of ${queriedPackages} exact dependencies.`;
  }

  return {
    vulnerabilityScan: {
      status: isPartial ? "partial" : "completed",
      reason: partialReason,
      source: "osv.dev",
      evidenceLevel: "VERIFIED",
      queriedPackages,
      unpinnedPackages: initial.unpinnedPackages,
      vulnerablePackagesCount,
      advisoryCount,
      batchCount,
      detailSuccessCount,
      detailFailureCount,
      scannedAt: new Date(nowMs).toISOString(),
      message,
    },
    vulnerabilities: findings,
  };
}
