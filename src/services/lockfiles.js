/**
 * RepoMedic M1.1 — Dependency Lockfile Detection, Fetching & Parsing
 * Scope: npm package-lock.json (v2/v3) and Python requirements.txt (exact `==` pins only).
 * Untrusted repository files are parsed strictly as data; no repo code is ever executed.
 */

export const MAX_LOCKFILE_BYTES = 2 * 1024 * 1024; // 2 MB per file
export const MAX_LOCKFILES_PER_SCAN = 5;
export const LOCKFILE_TIMEOUT_MS = 10000;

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

async function readLockfileResponseWithTimeout(
  rawUrl,
  fetchFn,
  { candidatePath, declaredFallbackBytes, normalizedMaxBytes, signal = null, timeoutMs = LOCKFILE_TIMEOUT_MS } = {}
) {
  if (signal?.aborted) {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  const normalizedTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : LOCKFILE_TIMEOUT_MS;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  let timedOut = false;
  let onExternalAbort = null;
  let timerId = null;

  if (controller) {
    if (signal) {
      onExternalAbort = () => controller.abort();
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    timerId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, normalizedTimeoutMs);
  }

  try {
    const res = controller ? await fetchFn(rawUrl, { signal: controller.signal }) : await fetchFn(rawUrl);

    if (res.status === 404) {
      return { kind: "error", result: { path: candidatePath, status: "missing_404", bytes: declaredFallbackBytes, error: "Lockfile not found at target ref (HTTP 404)." } };
    }
    if (!res.ok) {
      return { kind: "error", result: { path: candidatePath, status: "unavailable", bytes: declaredFallbackBytes, error: `Failed fetching lockfile (HTTP ${res.status}).` } };
    }

    const contentLengthHeader = res.headers?.get?.("content-length");
    if (typeof contentLengthHeader === "string" && /^\d+$/.test(contentLengthHeader.trim())) {
      const declaredBytes = Number.parseInt(contentLengthHeader.trim(), 10);
      if (declaredBytes > normalizedMaxBytes) {
        return {
          kind: "too_large",
          bytes: declaredBytes,
          error: `Lockfile response exceeds ${normalizedMaxBytes} byte limit (${declaredBytes} bytes).`,
        };
      }
    }

    const text = await raceSignalAbort(res.text(), controller?.signal);
    return { kind: "ok", text };
  } catch {
    if (signal?.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    if (timedOut) {
      return {
        kind: "error",
        result: {
          path: candidatePath,
          status: "unavailable",
          bytes: declaredFallbackBytes,
          error: `Lockfile request timed out after ${Math.round(normalizedTimeoutMs / 1000)}s.`,
        },
      };
    }
    return {
      kind: "error",
      result: {
        path: candidatePath,
        status: "unavailable",
        bytes: declaredFallbackBytes,
        error: "Network error fetching lockfile from raw.githubusercontent.com.",
      },
    };
  } finally {
    if (timerId !== null) clearTimeout(timerId);
    if (signal && onExternalAbort) {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

const RAW_GITHUB_BASE = "https://raw.githubusercontent.com";
const MAX_LINE_LENGTH = 4096;

const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "vendor",
  "dist",
  "build",
  ".venv",
  "venv",
  "__pycache__",
]);

const DEFERRED_LOCKFILE_BASENAMES = new Set([
  "yarn.lock",
  "pnpm-lock.yaml",
  "poetry.lock",
  "pipfile.lock",
  "cargo.lock",
  "go.mod",
  "go.sum",
]);

const NPM_NAME_RE = /^(?:@[a-zA-Z0-9-~][a-zA-Z0-9-._~]*\/)?[a-zA-Z0-9-~][a-zA-Z0-9-._~]*$/;
const SEMVER_EXACT_RE =
  /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const NON_REGISTRY_SPEC_RE = /^(?:git\+|git:|https?:|file:|github:|gitlab:|bitbucket:|workspace:|npm:)/i;
const PYPI_DIRECTIVE_RE =
  /^(?:-r|--requirement|-c|--constraint|-i|--index-url|--extra-index-url|-f|--find-links|--trusted-host|--no-index|--only-binary|--no-binary|--prefer-binary|--pre|--use-pep517|--no-build-isolation|--break-system-packages|--hash)\b/i;
const PYPI_EDITABLE_RE = /^(?:-e\s*=?\s*|--editable(?:\s+|\s*=\s*))(\S.*)$/i;
const PYPI_URL_OR_PATH_RE = /^(?:git\+|hg\+|svn\+|bzr\+|https?:\/\/|file:\/\/|\.\.?\/|\/)/i;
const KNOWN_NPM_REGISTRY_HOSTS = new Set([
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "npm.pkg.github.com",
]);
const PYPI_DIRECT_AT_RE = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[[^\]]*\])?\s*@\s*(.+)$/;
const PYPI_REQ_LINE_RE = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[([^\]]*)\])?\s*(.*)$/;
const PEP440_EXACT_VER_RE = /^(?=.*\d)[A-Za-z0-9.+!_-]+$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizePath(rawPath) {
  if (typeof rawPath !== "string") return "";
  return rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/");
}

function hasIgnoredSegment(segments) {
  if (segments.length <= 1) return false;
  return segments.slice(0, -1).some((seg) => IGNORED_DIRECTORIES.has(seg.toLowerCase()));
}

function utf8ByteLength(text) {
  if (typeof text !== "string") return 0;
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

function isValidNpmPackageName(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 214 && NPM_NAME_RE.test(name);
}

export function normalizePyPiName(name) {
  if (typeof name !== "string") return "";
  return name.trim().toLowerCase().replace(/[-_.]+/g, "-");
}

function collectDirectNpmNames(pkgManifest) {
  const names = new Set();
  if (!isPlainObject(pkgManifest)) return { names, hasMaps: false };
  let hasMaps = false;
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    if (isPlainObject(pkgManifest[field])) {
      hasMaps = true;
      for (const depName of Object.keys(pkgManifest[field])) {
        names.add(depName);
      }
    }
  }
  return { names, hasMaps };
}

function classifyNpmResolvedUrl(rawResolved) {
  if (!rawResolved) return null;
  if (/^(?:git\+|git:|file:|github:|gitlab:|bitbucket:|workspace:)/i.test(rawResolved)) {
    return "non_registry_source";
  }
  if (/^https?:\/\//i.test(rawResolved)) {
    try {
      const parsed = new URL(rawResolved);
      if (parsed.protocol !== "https:") {
        return "custom_tarball_url";
      }
      const host = parsed.hostname.toLowerCase();
      const isKnownRegistry =
        KNOWN_NPM_REGISTRY_HOSTS.has(host) || host.endsWith(".registry.npmjs.org");
      const isRegistryTarballPath =
        parsed.pathname.includes("/-/") && /\.tgz$/i.test(parsed.pathname);
      if (isKnownRegistry || isRegistryTarballPath) {
        return null;
      }
      return "custom_tarball_url";
    } catch {
      return "custom_tarball_url";
    }
  }
  return "non_registry_source";
}

function classifyPackageLockEntry(pkgKey, entry, directNames, hasDirectMaps, path) {
  const lastNmIdx = pkgKey.lastIndexOf("node_modules/");
  const firstNmIdx = pkgKey.indexOf("node_modules/");
  if (entry.link === true || lastNmIdx === -1) {
    return { skipReason: "workspace_or_link" };
  }

  const installedKeyName = pkgKey.slice(lastNmIdx + "node_modules/".length);
  const rawCanonical = typeof entry.name === "string" && entry.name.trim()
    ? entry.name.trim()
    : installedKeyName;

  if (!isValidNpmPackageName(rawCanonical) || !isValidNpmPackageName(installedKeyName)) {
    return { skipReason: "invalid_package_name" };
  }

  const isTopLevel = pkgKey.startsWith("node_modules/") && firstNmIdx === lastNmIdx;
  const isDirect = !isTopLevel
    ? false
    : hasDirectMaps
      ? directNames.has(installedKeyName) || directNames.has(rawCanonical)
      : null;

  const scope = entry.dev === true || entry.devOptional === true
    ? "dev"
    : entry.optional === true
      ? "optional"
      : "prod";

  const rawVersion = typeof entry.version === "string" ? entry.version.trim() : "";
  const rawResolved = typeof entry.resolved === "string" ? entry.resolved.trim() : "";
  const resolvedRejectReason = classifyNpmResolvedUrl(rawResolved);

  if (
    !rawVersion ||
    NON_REGISTRY_SPEC_RE.test(rawVersion) ||
    !SEMVER_EXACT_RE.test(rawVersion) ||
    resolvedRejectReason !== null
  ) {
    return {
      unpinned: {
        ecosystem: "npm",
        name: rawCanonical,
        version: null,
        versionStatus: "version_unknown",
        rawSpec: resolvedRejectReason ? rawResolved : rawVersion || "(missing version)",
        reason: resolvedRejectReason
          ? resolvedRejectReason
          : !rawVersion
            ? "missing_version"
            : NON_REGISTRY_SPEC_RE.test(rawVersion)
              ? "url_or_vcs"
              : "range_or_unpinned",
        sourceFile: path,
        packagePath: pkgKey,
      },
    };
  }

  return {
    scannable: {
      ecosystem: "npm",
      name: rawCanonical,
      version: rawVersion,
      isDirect,
      scope,
      sourceFiles: [path],
      packagePaths: [pkgKey],
      evidenceLevel: "VERIFIED",
    },
  };
}

/**
 * Detect npm (`package-lock.json`) and Python (`requirements.txt`, `requirements/*.txt`) lockfiles
 * strictly from an already-fetched `git/trees` array without extra GitHub API calls.
 */
export function detectLockfiles(fileTree = [], options = {}) {
  const maxFiles =
    typeof options.maxFiles === "number" && Number.isFinite(options.maxFiles) && options.maxFiles >= 0
      ? Math.floor(options.maxFiles)
      : MAX_LOCKFILES_PER_SCAN;

  if (!Array.isArray(fileTree)) {
    return {
      selected: [],
      overflowSkipped: [],
      manifestOnlyFiles: [],
      deferredLockfiles: [],
    };
  }

  const seenCandidates = new Map();
  const packageLockDirs = new Set();
  const packageJsonDirs = new Map();
  const pythonManifests = new Map();
  const deferredLockfiles = new Set();
  let hasAnyRequirements = false;

  for (const item of fileTree) {
    if (!item || item.type !== "blob") continue;
    const normPath = normalizePath(item.path);
    if (!normPath) continue;

    const segments = normPath.split("/");
    if (hasIgnoredSegment(segments)) continue;

    const basename = segments[segments.length - 1];
    const lowerBase = basename.toLowerCase();
    const dir = segments.length > 1 ? segments.slice(0, -1).join("/") : "";
    const parentDir = segments.length >= 2 ? segments[segments.length - 2].toLowerCase() : "";

    if (lowerBase === "package-lock.json") {
      packageLockDirs.add(dir);
      if (!seenCandidates.has(normPath)) {
        seenCandidates.set(normPath, {
          path: normPath,
          ecosystem: "npm",
          kind: "npm_lockfile",
          depth: segments.length - 1,
          size: typeof item.size === "number" && Number.isFinite(item.size) ? item.size : null,
        });
      }
      continue;
    }

    if (lowerBase === "requirements.txt" || (parentDir === "requirements" && lowerBase.endsWith(".txt"))) {
      hasAnyRequirements = true;
      if (!seenCandidates.has(normPath)) {
        seenCandidates.set(normPath, {
          path: normPath,
          ecosystem: "PyPI",
          kind: "python_requirements",
          depth: segments.length - 1,
          size: typeof item.size === "number" && Number.isFinite(item.size) ? item.size : null,
        });
      }
      continue;
    }

    if (lowerBase === "package.json") {
      packageJsonDirs.set(dir, normPath);
    } else if (lowerBase === "pyproject.toml" || lowerBase === "pipfile") {
      pythonManifests.set(normPath, true);
    } else if (DEFERRED_LOCKFILE_BASENAMES.has(lowerBase)) {
      deferredLockfiles.add(normPath);
    }
  }

  const sorted = [...seenCandidates.values()].sort((a, b) => {
    const aIsRoot = a.depth === 0 ? 0 : 1;
    const bIsRoot = b.depth === 0 ? 0 : 1;
    if (aIsRoot !== bIsRoot) return aIsRoot - bIsRoot;
    if (a.depth !== b.depth) return a.depth - b.depth;
    return a.path.localeCompare(b.path, "en");
  });

  const selected = sorted.slice(0, maxFiles);
  const overflowSkipped = sorted.slice(maxFiles).map((item) => ({
    path: item.path,
    reason: "max_lockfiles_exceeded",
  }));

  const manifestOnlyFiles = [];
  for (const [dir, pkgJsonPath] of packageJsonDirs.entries()) {
    if (!packageLockDirs.has(dir)) {
      manifestOnlyFiles.push(pkgJsonPath);
    }
  }
  if (!hasAnyRequirements) {
    for (const pyManifest of pythonManifests.keys()) {
      manifestOnlyFiles.push(pyManifest);
    }
  }
  manifestOnlyFiles.sort((a, b) => a.localeCompare(b, "en"));

  return {
    selected,
    overflowSkipped,
    manifestOnlyFiles,
    deferredLockfiles: [...deferredLockfiles].sort((a, b) => a.localeCompare(b, "en")),
  };
}

/** Parse npm `package-lock.json` v2/v3 strictly as data. */
export function parsePackageLock(content, path = "package-lock.json") {
  if (typeof content !== "string" || !content.trim()) {
    return {
      path,
      ecosystem: "npm",
      kind: "npm_lockfile",
      status: "malformed",
      lockfileVersion: null,
      scannable: [],
      unpinned: [],
      skippedCount: 0,
      error: "Empty or non-string package-lock.json content.",
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return {
      path,
      ecosystem: "npm",
      kind: "npm_lockfile",
      status: "malformed",
      lockfileVersion: null,
      scannable: [],
      unpinned: [],
      skippedCount: 0,
      error: "Invalid JSON in package-lock.json.",
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      path,
      ecosystem: "npm",
      kind: "npm_lockfile",
      status: "malformed",
      lockfileVersion: null,
      scannable: [],
      unpinned: [],
      skippedCount: 0,
      error: "Top-level package-lock.json payload is not an object.",
    };
  }

  const version = parsed.lockfileVersion;
  if (version !== 2 && version !== 3) {
    return {
      path,
      ecosystem: "npm",
      kind: "npm_lockfile",
      status: "unsupported_version",
      lockfileVersion: typeof version === "number" ? version : null,
      scannable: [],
      unpinned: [],
      skippedCount: 0,
      error: `Unsupported package-lock.json lockfileVersion (${String(version ?? "missing")}); only v2 and v3 are supported.`,
    };
  }

  if (!isPlainObject(parsed.packages)) {
    return {
      path,
      ecosystem: "npm",
      kind: "npm_lockfile",
      status: "malformed",
      lockfileVersion: version,
      scannable: [],
      unpinned: [],
      skippedCount: 0,
      error: "Missing packages map in v2/v3 package-lock.json.",
    };
  }

  const rootEntry = Object.hasOwn(parsed.packages, "") ? parsed.packages[""] : null;
  const { names: directNames, hasMaps: hasDirectMaps } = collectDirectNpmNames(
    rootEntry || parsed
  );

  const scannable = [];
  const unpinned = [];
  let skippedCount = 0;

  for (const [pkgKey, entry] of Object.entries(parsed.packages)) {
    if (pkgKey === "") continue;
    if (!isPlainObject(entry)) {
      skippedCount += 1;
      continue;
    }

    const result = classifyPackageLockEntry(pkgKey, entry, directNames, hasDirectMaps, path);
    if (result.skipReason) {
      skippedCount += 1;
    } else if (result.unpinned) {
      unpinned.push(result.unpinned);
    } else if (result.scannable) {
      scannable.push(result.scannable);
    }
  }

  return {
    path,
    ecosystem: "npm",
    kind: "npm_lockfile",
    status: "parsed",
    lockfileVersion: version,
    scannable,
    unpinned,
    skippedCount,
    error: null,
  };
}

function joinLogicalLines(content) {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const logical = [];
  let current = "";
  let startLine = 1;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].slice(0, MAX_LINE_LENGTH);
    if (current === "") {
      startLine = i + 1;
    }
    if (current === "" && raw.trimStart().startsWith("#")) {
      logical.push({ text: raw, line: startLine });
    } else if (raw.endsWith("\\") && !raw.endsWith("\\\\")) {
      current += raw.slice(0, -1) + " ";
    } else {
      current += raw;
      logical.push({ text: current, line: startLine });
      current = "";
    }
  }
  if (current !== "") {
    logical.push({ text: current, line: startLine });
  }
  return logical;
}

function stripRequirementCommentAndOptions(text) {
  // Strip full-line comments or whitespace-preceded `# comments` while preserving URL `#egg=` fragments
  const withoutComment = text.replace(/(?:^|\s+)#.*$/, "").trim();
  // Strip trailing pip hash/option tokens cleanly
  return withoutComment
    .replace(/\s+--(?:hash|global-option|install-option|config-settings)(?:=\S+|\s+\S+)/g, "")
    .trim();
}

function unwrapOuterParens(spec) {
  if (typeof spec !== "string" || !spec.startsWith("(") || !spec.endsWith(")")) {
    return { unwrapped: spec, emptyParens: false };
  }
  let depth = 0;
  for (let i = 0; i < spec.length; i += 1) {
    if (spec[i] === "(") depth += 1;
    else if (spec[i] === ")") depth -= 1;
    if (depth === 0 && i < spec.length - 1) {
      return { unwrapped: spec, emptyParens: false };
    }
    if (depth < 0) {
      return { unwrapped: spec, emptyParens: false };
    }
  }
  if (depth !== 0) {
    return { unwrapped: spec, emptyParens: false };
  }
  const inner = spec.slice(1, -1).trim();
  return { unwrapped: inner, emptyParens: inner.length === 0 };
}

/** Parse Python `requirements.txt` (only exact `==` pins are marked scannable). */
export function parseRequirementsTxt(content, path = "requirements.txt") {
  if (typeof content !== "string") {
    return {
      path,
      ecosystem: "PyPI",
      kind: "python_requirements",
      status: "malformed",
      lockfileVersion: null,
      scannable: [],
      unpinned: [],
      skippedCount: 0,
      error: "Non-string requirements.txt content.",
    };
  }

  const scannable = [];
  const unpinned = [];
  let skippedCount = 0;

  for (const { text, line } of joinLogicalLines(content)) {
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const cleanFull = stripRequirementCommentAndOptions(trimmed);
    if (!cleanFull) continue;

    const editableMatch = cleanFull.match(PYPI_EDITABLE_RE);
    if (editableMatch) {
      unpinned.push({
        ecosystem: "PyPI",
        name: null,
        version: null,
        versionStatus: "version_unknown",
        rawSpec: cleanFull,
        reason: "url_or_vcs",
        sourceFile: path,
        line,
      });
      continue;
    }

    if (PYPI_DIRECTIVE_RE.test(cleanFull) || cleanFull.startsWith("-")) {
      skippedCount += 1;
      continue;
    }

    const semiIdx = cleanFull.indexOf(";");
    const specPart = (semiIdx === -1 ? cleanFull : cleanFull.slice(0, semiIdx)).trim();
    const envMarker = semiIdx === -1 ? null : cleanFull.slice(semiIdx + 1).trim() || null;

    if (!specPart) continue;

    const atMatch = specPart.match(PYPI_DIRECT_AT_RE);
    if (atMatch) {
      unpinned.push({
        ecosystem: "PyPI",
        name: normalizePyPiName(atMatch[1]),
        version: null,
        versionStatus: "version_unknown",
        rawSpec: specPart,
        reason: "url_or_vcs",
        sourceFile: path,
        line,
        hasMarker: Boolean(envMarker),
      });
      continue;
    }

    if (PYPI_URL_OR_PATH_RE.test(specPart)) {
      unpinned.push({
        ecosystem: "PyPI",
        name: null,
        version: null,
        versionStatus: "version_unknown",
        rawSpec: specPart,
        reason: "url_or_vcs",
        sourceFile: path,
        line,
        hasMarker: Boolean(envMarker),
      });
      continue;
    }

    const match = specPart.match(PYPI_REQ_LINE_RE);
    if (!match) {
      skippedCount += 1;
      continue;
    }

    const canonicalName = normalizePyPiName(match[1]);
    const rawVersionSpec = (match[3] || "").trim();

    if (!rawVersionSpec) {
      unpinned.push({
        ecosystem: "PyPI",
        name: canonicalName,
        version: null,
        versionStatus: "version_unknown",
        rawSpec: specPart,
        reason: "unpinned",
        sourceFile: path,
        line,
        hasMarker: Boolean(envMarker),
      });
      continue;
    }

    const { unwrapped: versionSpec, emptyParens } = unwrapOuterParens(rawVersionSpec);
    if (emptyParens) {
      skippedCount += 1;
      continue;
    }

    if (versionSpec.startsWith("===")) {
      unpinned.push({
        ecosystem: "PyPI",
        name: canonicalName,
        version: null,
        versionStatus: "version_unknown",
        rawSpec: specPart,
        reason: "arbitrary_equality",
        sourceFile: path,
        line,
        hasMarker: Boolean(envMarker),
      });
      continue;
    }

    const exactPinMatch = versionSpec.match(/^==\s*([^,;<>=!~\s]+)$/);
    if (exactPinMatch) {
      const exactVer = exactPinMatch[1];
      if (!exactVer.includes("*") && PEP440_EXACT_VER_RE.test(exactVer)) {
        scannable.push({
          ecosystem: "PyPI",
          name: canonicalName,
          version: exactVer,
          isDirect: null,
          scope: "unknown",
          sourceFiles: [path],
          packagePaths: [`${path}:${line}`],
          hasMarker: Boolean(envMarker),
          evidenceLevel: "VERIFIED",
        });
        continue;
      }
    }

    if (/^(?:==|>=|<=|~=|!=|>|<)/.test(versionSpec)) {
      unpinned.push({
        ecosystem: "PyPI",
        name: canonicalName,
        version: null,
        versionStatus: "version_unknown",
        rawSpec: specPart,
        reason: "range_or_unpinned",
        sourceFile: path,
        line,
        hasMarker: Boolean(envMarker),
      });
      continue;
    }

    skippedCount += 1;
  }

  return {
    path,
    ecosystem: "PyPI",
    kind: "python_requirements",
    status: "parsed",
    lockfileVersion: null,
    scannable,
    unpinned,
    skippedCount,
    error: null,
  };
}

function mergeDirectFlag(existing, incoming) {
  if (existing === true || incoming === true) return true;
  if (existing === false || incoming === false) return false;
  return null;
}

const SCOPE_RANK = new Map([
  ["prod", 3],
  ["optional", 2],
  ["dev", 1],
  ["unknown", 0],
]);

function mergeScope(existing, incoming) {
  const rankA = SCOPE_RANK.get(existing) ?? 0;
  const rankB = SCOPE_RANK.get(incoming) ?? 0;
  return rankB > rankA ? incoming : existing;
}

/**
 * Deduplicate and normalize parsed lockfile records using Map (safe against prototype keys).
 * Distinct versions of the same package are preserved cleanly.
 */
export function normalizeDependencies(parsedFiles = []) {
  const scannableMap = new Map();
  const unpinnedMap = new Map();

  for (const fileResult of parsedFiles) {
    if (!fileResult || fileResult.status !== "parsed") continue;

    for (const dep of fileResult.scannable || []) {
      const key = `${dep.ecosystem}\0${dep.name}\0${dep.version}`;
      const existing = scannableMap.get(key);
      if (!existing) {
        scannableMap.set(key, {
          ecosystem: dep.ecosystem,
          name: dep.name,
          version: dep.version,
          isDirect: dep.isDirect ?? null,
          scope: dep.scope || "unknown",
          sourceFiles: [...new Set(dep.sourceFiles || [])],
          packagePaths: [...new Set(dep.packagePaths || [])],
          evidenceLevel: "VERIFIED",
        });
      } else {
        existing.isDirect = mergeDirectFlag(existing.isDirect, dep.isDirect);
        existing.scope = mergeScope(existing.scope, dep.scope || "unknown");
        for (const sf of dep.sourceFiles || []) {
          if (!existing.sourceFiles.includes(sf)) existing.sourceFiles.push(sf);
        }
        for (const pp of dep.packagePaths || []) {
          if (!existing.packagePaths.includes(pp)) existing.packagePaths.push(pp);
        }
      }
    }

    for (const item of fileResult.unpinned || []) {
      const uKey = `${item.ecosystem}\0${item.name ?? ""}\0${item.reason}\0${item.rawSpec}\0${item.sourceFile}\0${item.line ?? item.packagePath ?? ""}`;
      if (!unpinnedMap.has(uKey)) {
        unpinnedMap.set(uKey, { ...item });
      }
    }
  }

  return {
    scannableDependencies: [...scannableMap.values()],
    unpinnedDependencies: [...unpinnedMap.values()],
  };
}

function buildRawGitHubUrl(owner, repo, ref, filePath) {
  const encodedRef = ref
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const encodedPath = filePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${RAW_GITHUB_BASE}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodedRef}/${encodedPath}`;
}

/**
 * Bounded, quota-free raw.githubusercontent.com lockfile fetcher & parser.
 * Never consumes api.github.com request budget and never runs on private repos.
 */
export async function fetchRepoLockfiles({
  owner,
  repo,
  lastCommitSha = null,
  defaultBranch = null,
  fileTree = [],
  fileTreeState = "unavailable",
  isPrivate = false,
  maxBytes = MAX_LOCKFILE_BYTES,
  maxFiles = MAX_LOCKFILES_PER_SCAN,
  fetchFn = globalThis.fetch,
  signal = null,
  timeoutMs = LOCKFILE_TIMEOUT_MS,
} = {}) {
  if (signal?.aborted) {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }
  const normalizedMaxBytes =
    typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.floor(maxBytes)
      : MAX_LOCKFILE_BYTES;
  const safeTreeState =
    fileTreeState === "complete" || fileTreeState === "truncated"
      ? fileTreeState
      : "unavailable";

  if (safeTreeState === "unavailable") {
    return {
      status: "unavailable",
      reason: "tree_unavailable",
      treeState: safeTreeState,
      refUsed: null,
      files: [],
      manifestOnlyFiles: [],
      deferredLockfiles: [],
      skippedFiles: [],
      scannableDependencies: [],
      unpinnedDependencies: [],
      summary: {
        totalLockfilesDetected: 0,
        totalLockfilesParsed: 0,
        totalScannable: 0,
        totalUnpinned: 0,
        totalDirect: 0,
        totalTransitive: 0,
      },
    };
  }

  const detected = detectLockfiles(fileTree, { maxFiles });
  const totalDetected = detected.selected.length + detected.overflowSkipped.length;
  const ref =
    (typeof lastCommitSha === "string" && lastCommitSha.trim()) ||
    (typeof defaultBranch === "string" && defaultBranch.trim()) ||
    null;

  if (isPrivate === true) {
    return {
      status: "unavailable",
      reason: "private_repo_unsupported",
      treeState: safeTreeState,
      refUsed: ref,
      files: [],
      manifestOnlyFiles: detected.manifestOnlyFiles,
      deferredLockfiles: detected.deferredLockfiles,
      skippedFiles: detected.overflowSkipped,
      scannableDependencies: [],
      unpinnedDependencies: [],
      summary: {
        totalLockfilesDetected: totalDetected,
        totalLockfilesParsed: 0,
        totalScannable: 0,
        totalUnpinned: 0,
        totalDirect: 0,
        totalTransitive: 0,
      },
    };
  }

  if (detected.selected.length === 0) {
    const hasOverflow = detected.overflowSkipped.length > 0;
    return {
      status: hasOverflow || safeTreeState === "truncated" ? "partial" : "no_lockfiles",
      reason: safeTreeState === "truncated"
        ? "tree_truncated"
        : hasOverflow
          ? "max_lockfiles_exceeded"
          : null,
      treeState: safeTreeState,
      refUsed: ref,
      files: [],
      manifestOnlyFiles: detected.manifestOnlyFiles,
      deferredLockfiles: detected.deferredLockfiles,
      skippedFiles: detected.overflowSkipped,
      scannableDependencies: [],
      unpinnedDependencies: [],
      summary: {
        totalLockfilesDetected: totalDetected,
        totalLockfilesParsed: 0,
        totalScannable: 0,
        totalUnpinned: 0,
        totalDirect: 0,
        totalTransitive: 0,
      },
    };
  }

  if (!ref || typeof fetchFn !== "function") {
    return {
      status: "unavailable",
      reason: !ref ? "missing_ref" : "fetch_unavailable",
      treeState: safeTreeState,
      refUsed: ref,
      files: [],
      manifestOnlyFiles: detected.manifestOnlyFiles,
      deferredLockfiles: detected.deferredLockfiles,
      skippedFiles: detected.overflowSkipped,
      scannableDependencies: [],
      unpinnedDependencies: [],
      summary: {
        totalLockfilesDetected: totalDetected,
        totalLockfilesParsed: 0,
        totalScannable: 0,
        totalUnpinned: 0,
        totalDirect: 0,
        totalTransitive: 0,
      },
    };
  }

  const fileResults = [];
  const skippedFiles = [...detected.overflowSkipped];

  for (const candidate of detected.selected) {
    if (candidate.size !== null && candidate.size > normalizedMaxBytes) {
      skippedFiles.push({ path: candidate.path, reason: "too_large", bytes: candidate.size });
      fileResults.push({
        path: candidate.path,
        ecosystem: candidate.ecosystem,
        kind: candidate.kind,
        status: "too_large",
        lockfileVersion: null,
        bytes: candidate.size,
        scannableCount: 0,
        unpinnedCount: 0,
        skippedCount: 0,
        error: `Lockfile exceeds ${normalizedMaxBytes} byte limit (${candidate.size} bytes in tree).`,
      });
      continue;
    }

    const rawUrl = buildRawGitHubUrl(owner, repo, ref, candidate.path);
    const readOutcome = await readLockfileResponseWithTimeout(rawUrl, fetchFn, {
      candidatePath: candidate.path,
      declaredFallbackBytes: candidate.size,
      normalizedMaxBytes,
      signal,
      timeoutMs,
    });

    if (readOutcome.kind === "too_large") {
      skippedFiles.push({ path: candidate.path, reason: "too_large", bytes: readOutcome.bytes });
      fileResults.push({
        path: candidate.path,
        ecosystem: candidate.ecosystem,
        kind: candidate.kind,
        status: "too_large",
        lockfileVersion: null,
        bytes: readOutcome.bytes,
        scannableCount: 0,
        unpinnedCount: 0,
        skippedCount: 0,
        error: readOutcome.error,
      });
      continue;
    }

    if (readOutcome.kind === "error") {
      fileResults.push({
        ecosystem: candidate.ecosystem,
        kind: candidate.kind,
        lockfileVersion: null,
        scannableCount: 0,
        unpinnedCount: 0,
        skippedCount: 0,
        ...readOutcome.result,
      });
      continue;
    }

    const text = readOutcome.text;

    const actualBytes = utf8ByteLength(text);
    if (actualBytes > normalizedMaxBytes) {
      skippedFiles.push({ path: candidate.path, reason: "too_large", bytes: actualBytes });
      fileResults.push({
        path: candidate.path,
        ecosystem: candidate.ecosystem,
        kind: candidate.kind,
        status: "too_large",
        lockfileVersion: null,
        bytes: actualBytes,
        scannableCount: 0,
        unpinnedCount: 0,
        skippedCount: 0,
        error: `Lockfile exceeds ${normalizedMaxBytes} byte limit (${actualBytes} bytes).`,
      });
      continue;
    }

    const parsed =
      candidate.kind === "npm_lockfile"
        ? parsePackageLock(text, candidate.path)
        : parseRequirementsTxt(text, candidate.path);

    fileResults.push({
      ...parsed,
      bytes: actualBytes,
      scannableCount: parsed.scannable.length,
      unpinnedCount: parsed.unpinned.length,
    });
  }

  const parsedFiles = fileResults.filter((f) => f.status === "parsed");
  const normalized = normalizeDependencies(parsedFiles);

  const hasIssues =
    safeTreeState === "truncated" ||
    skippedFiles.length > 0 ||
    fileResults.some((f) => f.status !== "parsed");
  const hasNetworkOrAccessFailure = fileResults.some((f) => f.status === "unavailable");

  let overallStatus = "parsed";
  let reason = null;
  if (parsedFiles.length === 0) {
    if (hasNetworkOrAccessFailure) {
      overallStatus = "unavailable";
      reason = "fetch_failed";
    } else {
      overallStatus = "partial";
      reason = safeTreeState === "truncated" ? "tree_truncated" : "no_parseable_lockfiles";
    }
  } else if (hasIssues) {
    overallStatus = "partial";
    reason = safeTreeState === "truncated" ? "tree_truncated" : "some_lockfiles_skipped_or_failed";
  }

  const filesSummary = fileResults.map((f) => ({
    path: f.path,
    ecosystem: f.ecosystem,
    kind: f.kind,
    status: f.status,
    lockfileVersion: f.lockfileVersion,
    bytes: f.bytes,
    scannableCount: f.scannableCount,
    unpinnedCount: f.unpinnedCount,
    skippedCount: f.skippedCount,
    error: f.error,
  }));

  const totalDirect = normalized.scannableDependencies.filter((d) => d.isDirect === true).length;
  const totalTransitive = normalized.scannableDependencies.filter((d) => d.isDirect === false).length;

  return {
    status: overallStatus,
    reason,
    treeState: safeTreeState,
    refUsed: ref,
    files: filesSummary,
    manifestOnlyFiles: detected.manifestOnlyFiles,
    deferredLockfiles: detected.deferredLockfiles,
    skippedFiles,
    scannableDependencies: normalized.scannableDependencies,
    unpinnedDependencies: normalized.unpinnedDependencies,
    summary: {
      totalLockfilesDetected: totalDetected,
      totalLockfilesParsed: parsedFiles.length,
      totalScannable: normalized.scannableDependencies.length,
      totalUnpinned: normalized.unpinnedDependencies.length,
      totalDirect,
      totalTransitive,
    },
  };
}
