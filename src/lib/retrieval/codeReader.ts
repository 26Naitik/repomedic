import {
  isBinaryBuffer,
  isBinaryExtension,
  isSensitiveFilePath,
} from "../index/tarballFetcher.ts";
import {
  buildRepoSliceCacheKey,
  getCachedRepoSlice,
  setCachedRepoSlice,
  type RedisLike,
} from "../protection/redisProtection.ts";
import { sanitizeSourceText } from "./sanitizer.ts";

export const MAX_READ_LINES = 150;
export const MAX_READ_SLICE_BYTES = 64 * 1024; // 64 KB slice response ceiling
export const MAX_FETCH_FILE_BYTES = 256 * 1024; // 256 KB max source file size
const MAX_ETAG_FILE_ENTRIES = 200;

export interface RepoFileLine {
  lineNumber: number;
  text: string;
}

export interface RepoSliceResult {
  ok: true;
  path: string;
  ref: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncatedByLines: boolean;
  truncatedByBytes: boolean;
  redactionCount: number;
  cached: boolean;
  lines: RepoFileLine[];
  rawLinesForValidation: string[];
}

export interface RepoSliceErrorResult {
  ok: false;
  path: string;
  errorCode:
    | "INVALID_PATH"
    | "SENSITIVE_FILE_BLOCKED"
    | "BINARY_SKIPPED"
    | "FILE_TOO_LARGE"
    | "NOT_FOUND"
    | "MISSING_REF"
    | "GITHUB_FETCH_FAILED";
  message: string;
  byteLength?: number;
}

export type ReadRepoSliceOutcome = RepoSliceResult | RepoSliceErrorResult;

interface EtagFileEntry {
  etag: string | null;
  text: string;
  byteLength: number;
}

const etagFileCache = new Map<string, EtagFileEntry>();

function setBoundedEtagEntry(key: string, entry: EtagFileEntry): void {
  if (etagFileCache.size >= MAX_ETAG_FILE_ENTRIES) {
    const oldestKey = etagFileCache.keys().next().value;
    if (oldestKey) etagFileCache.delete(oldestKey);
  }
  etagFileCache.set(key, entry);
}

export function clearRepoFileEtagCacheForTests(): void {
  etagFileCache.clear();
}

export function validateSafeRepoPath(rawPath: string): string | null {
  if (typeof rawPath !== "string") return null;
  let cleaned = rawPath.trim().replace(/^\.\//, "");
  if (!cleaned || cleaned.includes("\0") || cleaned.includes("\\")) return null;
  if (cleaned.startsWith("/") || /^[A-Za-z]:/.test(cleaned) || /^[a-z]+:\/\//i.test(cleaned)) {
    return null;
  }
  // Collapse redundant slashes without allowing dot segments
  const parts = cleaned.split("/").filter((seg) => seg.length > 0);
  if (parts.length === 0 || parts.some((seg) => seg === "." || seg === "..")) {
    return null;
  }
  cleaned = parts.join("/");
  return cleaned.length > 500 ? null : cleaned;
}

function encodePathSegments(relPath: string): string {
  return relPath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export interface FetchPinnedFileDeps {
  fetchFn?: typeof fetch;
}

async function fetchPinnedRepoFileText(options: {
  owner: string;
  repo: string;
  path: string;
  ref: string;
  githubToken?: string | null;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}): Promise<
  | { ok: true; text: string; byteLength: number }
  | { ok: false; errorCode: RepoSliceErrorResult["errorCode"]; message: string; byteLength?: number }
> {
  const { owner, repo, path, ref, githubToken, signal } = options;
  const fetchImpl = options.fetchFn || fetch;
  const cacheKey = `${owner.toLowerCase()}/${repo.toLowerCase()}@${ref}:${path}:${githubToken ? "auth" : "anon"}`;
  const existingEtag = etagFileCache.get(cacheKey);

  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repo
  )}/contents/${encodePathSegments(path)}?ref=${encodeURIComponent(ref)}`;

  const headers: Record<string, string> = {
    Accept: "application/vnd.github.raw+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }
  if (existingEtag?.etag) {
    headers["If-None-Match"] = existingEtag.etag;
  }

  let res: Response;
  try {
    res = await fetchImpl(url, { headers, signal });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw err;
    }
    return {
      ok: false,
      errorCode: "GITHUB_FETCH_FAILED",
      message: "Failed to fetch repository file from GitHub.",
    };
  }

  if (res.status === 304 && existingEtag) {
    return {
      ok: true,
      text: existingEtag.text,
      byteLength: existingEtag.byteLength,
    };
  }

  if (res.status === 404) {
    return {
      ok: false,
      errorCode: "NOT_FOUND",
      message: `File "${path}" does not exist at pinned commit ${ref.slice(0, 7)}.`,
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      errorCode: "GITHUB_FETCH_FAILED",
      message: `GitHub Contents API returned HTTP ${res.status} for "${path}".`,
    };
  }

  const contentLenHeader = Number(res.headers.get("content-length"));
  if (Number.isFinite(contentLenHeader) && contentLenHeader > MAX_FETCH_FILE_BYTES) {
    return {
      ok: false,
      errorCode: "FILE_TOO_LARGE",
      message: `File "${path}" exceeds the 256 KB maximum readable file limit (${contentLenHeader} bytes).`,
      byteLength: contentLenHeader,
    };
  }

  const arrayBuffer = await res.arrayBuffer();
  const rawBuf = Buffer.from(arrayBuffer);

  // If GitHub returned JSON metadata instead of raw content (e.g., Content JSON with base64)
  let fileBuf = rawBuf;
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    try {
      const parsed = JSON.parse(rawBuf.toString("utf8")) as {
        type?: string;
        size?: number;
        encoding?: string;
        content?: string;
      };
      if (parsed && typeof parsed === "object" && "encoding" in parsed) {
        if (parsed.type && parsed.type !== "file") {
          return {
            ok: false,
            errorCode: "INVALID_PATH",
            message: `Path "${path}" is a ${parsed.type}, not a regular file.`,
          };
        }
        if (typeof parsed.size === "number" && parsed.size > MAX_FETCH_FILE_BYTES) {
          return {
            ok: false,
            errorCode: "FILE_TOO_LARGE",
            message: `File "${path}" exceeds the 256 KB limit (${parsed.size} bytes).`,
            byteLength: parsed.size,
          };
        }
        if (parsed.encoding === "base64" && typeof parsed.content === "string") {
          fileBuf = Buffer.from(parsed.content.replace(/\s+/g, ""), "base64");
        }
      }
    } catch {
      // Raw JSON source file itself (e.g. package.json returned via raw accept) — keep rawBuf!
    }
  }

  if (fileBuf.length > MAX_FETCH_FILE_BYTES) {
    return {
      ok: false,
      errorCode: "FILE_TOO_LARGE",
      message: `File "${path}" exceeds the 256 KB maximum readable file limit (${fileBuf.length} bytes).`,
      byteLength: fileBuf.length,
    };
  }

  if (isBinaryBuffer(fileBuf)) {
    return {
      ok: false,
      errorCode: "BINARY_SKIPPED",
      message: `File "${path}" appears to contain binary NUL bytes and cannot be inspected as source code.`,
    };
  }

  const text = fileBuf.toString("utf8");
  const etag = res.headers.get("etag");
  if (etag) {
    setBoundedEtagEntry(cacheKey, {
      etag,
      text,
      byteLength: fileBuf.length,
    });
  }

  return {
    ok: true,
    text,
    byteLength: fileBuf.length,
  };
}

/**
 * Bounded, sanitized file slice reader pinned to a commit SHA.
 * Enforces sensitive-file blocklist, binary exclusion, 256 KB max source size,
 * <= 150 lines & <= 64 KB output, ETag conditional fetching, and short Redis caching.
 */
export async function readSanitizedRepoFileSlice(options: {
  owner: string;
  repo: string;
  repoKey: string;
  resolvedCommitSha: string | null;
  path: string;
  startLine?: number;
  endLine?: number;
  redis?: RedisLike | null;
  githubToken?: string | null;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}): Promise<ReadRepoSliceOutcome> {
  const cleanPath = validateSafeRepoPath(options.path);
  if (!cleanPath) {
    return {
      ok: false,
      path: String(options.path || ""),
      errorCode: "INVALID_PATH",
      message: "Invalid or unsafe relative repository file path.",
    };
  }

  if (isSensitiveFilePath(cleanPath)) {
    return {
      ok: false,
      path: cleanPath,
      errorCode: "SENSITIVE_FILE_BLOCKED",
      message: `Reading sensitive credential/config file "${cleanPath}" is blocked by policy.`,
    };
  }

  if (isBinaryExtension(cleanPath)) {
    return {
      ok: false,
      path: cleanPath,
      errorCode: "BINARY_SKIPPED",
      message: `Binary file "${cleanPath}" cannot be inspected via read_file.`,
    };
  }

  const ref = (options.resolvedCommitSha || "").trim();
  if (!ref) {
    return {
      ok: false,
      path: cleanPath,
      errorCode: "MISSING_REF",
      message: "Cannot read file without a pinned commit SHA.",
    };
  }

  const rawStart =
    typeof options.startLine === "number" && Number.isFinite(options.startLine)
      ? Math.max(1, Math.trunc(options.startLine))
      : 1;
  const requestedEnd =
    typeof options.endLine === "number" && Number.isFinite(options.endLine)
      ? Math.max(rawStart, Math.trunc(options.endLine))
      : rawStart + MAX_READ_LINES - 1;
  const clampedEnd = Math.min(requestedEnd, rawStart + MAX_READ_LINES - 1);
  const truncatedByLines = requestedEnd > clampedEnd;

  const sliceCacheKey = buildRepoSliceCacheKey(
    options.repoKey,
    ref,
    cleanPath,
    rawStart,
    clampedEnd
  );

  if (options.redis) {
    try {
      const cached = await getCachedRepoSlice<RepoSliceResult>(options.redis, sliceCacheKey);
      if (cached && cached.ok && cached.path === cleanPath) {
        return { ...cached, cached: true };
      }
    } catch {
      // Redis slice cache miss/degradation should fall through cleanly to GitHub fetch
    }
  }

  const fetched = await fetchPinnedRepoFileText({
    owner: options.owner,
    repo: options.repo,
    path: cleanPath,
    ref,
    githubToken: options.githubToken,
    signal: options.signal,
    fetchFn: options.fetchFn,
  });

  if (!fetched.ok) {
    return {
      ok: false,
      path: cleanPath,
      errorCode: fetched.errorCode,
      message: fetched.message,
      byteLength: fetched.byteLength,
    };
  }

  const allLines = fetched.text.replace(/\r\n/g, "\n").split("\n");
  const totalLines = allLines.length;
  const effectiveStart = Math.min(rawStart, totalLines);
  const effectiveEnd = Math.min(clampedEnd, totalLines);

  const selectedRawLines = allLines.slice(effectiveStart - 1, effectiveEnd);
  const sanitized = sanitizeSourceText(selectedRawLines.join("\n"));
  const sanitizedLines = sanitized.sanitizedText.split("\n");

  const TRUNCATED_LINE_SUFFIX = " ...[LINE_TRUNCATED_AT_64KB]";
  const finalLines: RepoFileLine[] = [];
  const rawLinesForValidation: string[] = [];
  let runningBytes = 0;
  let truncatedByBytes = false;

  for (let i = 0; i < sanitizedLines.length; i += 1) {
    let lineText = sanitizedLines[i];
    let lineBytes = Buffer.byteLength(lineText, "utf8") + 1;

    if (runningBytes + lineBytes > MAX_READ_SLICE_BYTES) {
      truncatedByBytes = true;
      if (finalLines.length === 0) {
        // Hard-cap even a single oversized minified line at <= 64 KB
        const suffixBytes = Buffer.byteLength(TRUNCATED_LINE_SUFFIX, "utf8") + 1;
        const maxPrefixBytes = Math.max(0, MAX_READ_SLICE_BYTES - suffixBytes);
        const rawBuf = Buffer.from(lineText, "utf8").subarray(0, maxPrefixBytes);
        lineText = `${rawBuf.toString("utf8")}${TRUNCATED_LINE_SUFFIX}`;
        lineBytes = Buffer.byteLength(lineText, "utf8") + 1;
        runningBytes += lineBytes;
        finalLines.push({
          lineNumber: effectiveStart + i,
          text: lineText,
        });
        rawLinesForValidation.push(lineText);
      }
      break;
    }

    runningBytes += lineBytes;
    finalLines.push({
      lineNumber: effectiveStart + i,
      text: lineText,
    });
    rawLinesForValidation.push(lineText);
  }

  const finalEndLine =
    finalLines.length > 0 ? finalLines[finalLines.length - 1].lineNumber : effectiveStart;

  const outcome: RepoSliceResult = {
    ok: true,
    path: cleanPath,
    ref,
    startLine: effectiveStart,
    endLine: finalEndLine,
    totalLines,
    truncatedByLines: truncatedByLines || (requestedEnd > totalLines && finalEndLine < requestedEnd ? false : truncatedByLines),
    truncatedByBytes,
    redactionCount: sanitized.redactionCount,
    cached: false,
    lines: finalLines,
    rawLinesForValidation,
  };

  if (options.redis) {
    await setCachedRepoSlice(options.redis, sliceCacheKey, outcome).catch(() => false);
  }

  return outcome;
}
