import zlib from "node:zlib";
import { Transform, Readable } from "node:stream";
import tarStream from "tar-stream";

export const DEFAULT_MAX_COMPRESSED_BYTES = 10 * 1024 * 1024; // 10 MB
export const DEFAULT_MAX_EXTRACTED_BYTES = 30 * 1024 * 1024; // 30 MB decompression guard
export const DEFAULT_MAX_SOURCE_FILES = 600;
export const DEFAULT_MAX_FILE_BYTES = 250 * 1024; // 250 KB per file
export const DEFAULT_TARBALL_TIMEOUT_MS = 8_000;

const IGNORED_PATH_SEGMENTS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "coverage",
  ".cache",
  "vendor",
  "venv",
  ".venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  "target",
  ".tox",
]);

const SOURCE_EXTENSIONS = new Set([
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".py",
  ".pyw",
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".svgz",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".otf",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".wasm",
  ".so",
  ".dll",
  ".dylib",
  ".exe",
  ".bin",
  ".pyc",
  ".pyo",
  ".class",
  ".jar",
  ".mp4",
  ".mp3",
  ".wav",
  ".mov",
  ".sqlite",
  ".db",
]);

const CONFIG_BASENAME_REGEX =
  /^(package\.json|tsconfig(\.[a-z0-9_-]+)?\.json|jsconfig\.json)$/i;

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env($|\.)/i,
  /\.(pem|key|p12|pfx|p8|jks|keystore|crt|cer|der)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.(npmrc|pypirc|netrc|dockercfg|git-credentials)$/i,
  /^secrets?\.(json|ya?ml|toml|ini|txt)$/i,
  /^credentials?\.(json|ya?ml|toml|ini)$/i,
  /^service[-_]?account.*\.json$/i,
];

export interface TarballLimits {
  maxCompressedBytes: number;
  maxExtractedBytes: number;
  maxSourceFiles: number;
  maxFileBytes: number;
  timeoutMs: number;
}

export interface ExtractedSourceFile {
  path: string;
  content: string;
  bytes: number;
  isConfig: boolean;
}

export interface TarballFetchResult {
  sourceFiles: ExtractedSourceFile[];
  configFiles: Map<string, string>;
  partial: boolean;
  partialReasons: string[];
  stats: {
    totalTarEntries: number;
    skippedBinaryCount: number;
    skippedOversizedCount: number;
    skippedSensitiveFilesCount: number;
    skippedSecurityEntriesCount: number;
    compressedBytes: number;
    extractedBytes: number;
  };
}

export class TarballFetchError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status = 502, code = "tarball_fetch_failed") {
    super(message);
    this.name = "TarballFetchError";
    this.status = status;
    this.code = code;
  }
}

function parsePositiveInt(val: string | undefined, fallback: number): number {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

export function resolveTarballLimits(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<TarballLimits> = {}
): TarballLimits {
  return {
    maxCompressedBytes:
      overrides.maxCompressedBytes ??
      parsePositiveInt(env.INDEX_MAX_COMPRESSED_BYTES, DEFAULT_MAX_COMPRESSED_BYTES),
    maxExtractedBytes:
      overrides.maxExtractedBytes ??
      parsePositiveInt(env.INDEX_MAX_EXTRACTED_BYTES, DEFAULT_MAX_EXTRACTED_BYTES),
    maxSourceFiles:
      overrides.maxSourceFiles ??
      parsePositiveInt(env.INDEX_MAX_SOURCE_FILES, DEFAULT_MAX_SOURCE_FILES),
    maxFileBytes:
      overrides.maxFileBytes ??
      parsePositiveInt(env.INDEX_MAX_FILE_BYTES, DEFAULT_MAX_FILE_BYTES),
    timeoutMs:
      overrides.timeoutMs ??
      parsePositiveInt(env.INDEX_FETCH_TIMEOUT_MS, DEFAULT_TARBALL_TIMEOUT_MS),
  };
}

/** Reject path traversal, Windows/control characters, or malformed relative paths. */
export function sanitizeTarEntryPath(rawName: string): {
  safe: boolean;
  relativePath: string | null;
  isTopRootFile: boolean;
} {
  if (typeof rawName !== "string" || !rawName || rawName.includes("\0") || rawName.includes("\\")) {
    return { safe: false, relativePath: null, isTopRootFile: false };
  }
  const normalizedSlashes = rawName.replace(/^\.\//, "");
  if (normalizedSlashes.startsWith("/") || /^[A-Za-z]:/.test(normalizedSlashes)) {
    return { safe: false, relativePath: null, isTopRootFile: false };
  }
  const segments = normalizedSlashes.split("/").filter((s) => s.length > 0);
  if (segments.some((seg) => seg === "." || seg === "..")) {
    return { safe: false, relativePath: null, isTopRootFile: false };
  }
  // GitHub archives wrap everything under `<owner>-<repo>-<sha>/...`
  if (segments.length <= 1) {
    return { safe: true, relativePath: null, isTopRootFile: true };
  }
  const relSegments = segments.slice(1);
  return {
    safe: true,
    relativePath: relSegments.join("/"),
    isTopRootFile: false,
  };
}

export function isSensitiveFilePath(relPath: string): boolean {
  const parts = relPath.split("/");
  const base = parts[parts.length - 1] || "";
  if (SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(base))) {
    return true;
  }
  if (parts.some((seg) => /^\.aws$/i.test(seg) || /^\.ssh$/i.test(seg))) {
    return true;
  }
  return false;
}

function getExtension(relPath: string): string {
  const base = relPath.split("/").pop() || "";
  const idx = base.lastIndexOf(".");
  return idx >= 0 ? base.slice(idx).toLowerCase() : "";
}

export function isBinaryExtension(relPath: string): boolean {
  return BINARY_EXTENSIONS.has(getExtension(relPath));
}

function shouldSkipDirectory(relPath: string): boolean {
  const parts = relPath.split("/");
  // Check directory segments (exclude filename itself)
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (IGNORED_PATH_SEGMENTS.has(parts[i])) {
      return true;
    }
  }
  return false;
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 4096);
  for (let i = 0; i < checkLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isRelevantSourceOrConfig(relPath: string): { isSource: boolean; isConfig: boolean } {
  const base = relPath.split("/").pop() || "";
  if (CONFIG_BASENAME_REGEX.test(base)) {
    return { isSource: false, isConfig: true };
  }
  const ext = getExtension(relPath);
  if (SOURCE_EXTENSIONS.has(ext)) {
    return { isSource: true, isConfig: false };
  }
  return { isSource: false, isConfig: false };
}

/**
 * Stream-extract an in-memory gzip-compressed tar stream with strict zip-slip,
 * symlink, binary, sensitive-file, and resource-budget protections.
 */
export async function extractTarballStream(
  readable: Readable,
  limits: TarballLimits,
  options: { signal?: AbortSignal } = {}
): Promise<TarballFetchResult> {
  const sourceFiles: ExtractedSourceFile[] = [];
  const configFiles = new Map<string, string>();
  const partialReasons = new Set<string>();

  let totalTarEntries = 0;
  let skippedBinaryCount = 0;
  let skippedOversizedCount = 0;
  let skippedSensitiveFilesCount = 0;
  let skippedSecurityEntriesCount = 0;
  let compressedBytes = 0;
  let extractedBytes = 0;
  let stoppedEarly = false;

  return new Promise((resolve, reject) => {
    const extract = tarStream.extract();
    const gunzip = zlib.createGunzip();

    const finishSuccess = () => {
      resolve({
        sourceFiles,
        configFiles,
        partial: partialReasons.size > 0,
        partialReasons: Array.from(partialReasons),
        stats: {
          totalTarEntries,
          skippedBinaryCount,
          skippedOversizedCount,
          skippedSensitiveFilesCount,
          skippedSecurityEntriesCount,
          compressedBytes,
          extractedBytes,
        },
      });
    };

    const cleanupStreams = () => {
      readable.unpipe();
      gunzip.unpipe();
      readable.destroy();
      gunzip.destroy();
      extract.destroy();
    };

    const stopOnCap = (reason: string) => {
      if (stoppedEarly) return;
      stoppedEarly = true;
      partialReasons.add(reason);
      cleanupStreams();
      finishSuccess();
    };

    const onAbort = () => {
      cleanupStreams();
      const err = new Error("Tarball extraction aborted");
      err.name = "AbortError";
      reject(err);
    };

    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const compressedMeter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        compressedBytes += chunk.length;
        if (compressedBytes > limits.maxCompressedBytes) {
          stopOnCap("tarball_compressed_limit_reached");
          cb();
          return;
        }
        cb(null, chunk);
      },
    });

    extract.on("entry", (header, stream, next) => {
      if (stoppedEarly) {
        stream.resume();
        next();
        return;
      }

      totalTarEntries += 1;

      const entryType = header.type;
      const sanitized = sanitizeTarEntryPath(header.name || "");

      if (!sanitized.safe) {
        skippedSecurityEntriesCount += 1;
        partialReasons.add("suspicious_archive_paths_skipped");
        stream.resume();
        next();
        return;
      }

      // Reject symlinks, hardlinks, FIFOs, devices cleanly
      if (entryType !== "file") {
        if (entryType !== "directory") {
          skippedSecurityEntriesCount += 1;
        }
        stream.resume();
        next();
        return;
      }

      if (sanitized.isTopRootFile || !sanitized.relativePath) {
        stream.resume();
        next();
        return;
      }

      const relPath = sanitized.relativePath;
      if (shouldSkipDirectory(relPath)) {
        stream.resume();
        next();
        return;
      }

      if (isSensitiveFilePath(relPath)) {
        skippedSensitiveFilesCount += 1;
        stream.resume();
        next();
        return;
      }

      const ext = getExtension(relPath);
      if (BINARY_EXTENSIONS.has(ext)) {
        skippedBinaryCount += 1;
        stream.resume();
        next();
        return;
      }

      const { isSource, isConfig } = isRelevantSourceOrConfig(relPath);
      if (!isSource && !isConfig) {
        stream.resume();
        next();
        return;
      }

      if (isSource && sourceFiles.length >= limits.maxSourceFiles) {
        stream.resume();
        stopOnCap("max_source_files_reached");
        return;
      }

      const declaredSize = Number(header.size) || 0;
      if (declaredSize > limits.maxFileBytes) {
        skippedOversizedCount += 1;
        partialReasons.add("oversized_files_skipped");
        stream.resume();
        next();
        return;
      }

      const chunks: Buffer[] = [];
      let entryBytes = 0;
      let abortedEntry = false;

      stream.on("data", (rawChunk: unknown) => {
        if (stoppedEarly || abortedEntry) return;
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk));
        entryBytes += chunk.length;
        extractedBytes += chunk.length;

        if (entryBytes > limits.maxFileBytes) {
          abortedEntry = true;
          chunks.length = 0;
          skippedOversizedCount += 1;
          partialReasons.add("oversized_files_skipped");
          return;
        }

        if (extractedBytes > limits.maxExtractedBytes) {
          abortedEntry = true;
          chunks.length = 0;
          stopOnCap("max_extracted_bytes_reached");
          return;
        }

        chunks.push(chunk);
      });

      stream.on("end", () => {
        if (stoppedEarly) {
          next();
          return;
        }
        if (abortedEntry) {
          next();
          return;
        }
        const buf = Buffer.concat(chunks, entryBytes);
        if (isBinaryBuffer(buf)) {
          skippedBinaryCount += 1;
          next();
          return;
        }
        const content = buf.toString("utf8");
        if (isConfig) {
          configFiles.set(relPath, content);
        } else {
          sourceFiles.push({ path: relPath, content, bytes: entryBytes, isConfig: false });
        }
        next();
      });

      stream.on("error", () => {
        next();
      });
    });

    extract.on("finish", () => {
      options.signal?.removeEventListener("abort", onAbort);
      if (!stoppedEarly) {
        finishSuccess();
      }
    });

    const onStreamError = (err: Error) => {
      options.signal?.removeEventListener("abort", onAbort);
      if (stoppedEarly) return;
      cleanupStreams();
      reject(new TarballFetchError(err?.message || "Failed to decompress repository tarball.", 502, "tarball_stream_error"));
    };

    readable.on("error", onStreamError);
    compressedMeter.on("error", onStreamError);
    gunzip.on("error", onStreamError);
    extract.on("error", onStreamError);

    readable.pipe(compressedMeter).pipe(gunzip).pipe(extract);
  });
}

export async function fetchAndExtractRepoTarball(
  owner: string,
  repo: string,
  ref: string,
  options: {
    githubToken?: string | null;
    env?: Record<string, string | undefined>;
    limits?: Partial<TarballLimits>;
    signal?: AbortSignal;
    fetchFn?: typeof globalThis.fetch;
  } = {}
): Promise<TarballFetchResult> {
  const limits = resolveTarballLimits(options.env, options.limits);
  const fetchFn = options.fetchFn || globalThis.fetch;
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (options.signal?.aborted) {
    const err = new Error("Aborted");
    err.name = "AbortError";
    throw err;
  }
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const timerId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, limits.timeoutMs);

  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (typeof options.githubToken === "string" && options.githubToken.trim()) {
    headers["Authorization"] = `Bearer ${options.githubToken.trim()}`;
  }

  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tarball/${encodeURIComponent(ref)}`;

  try {
    const res = await fetchFn(url, { headers, redirect: "follow", signal: controller.signal });
    if (!res.ok) {
      if (res.status === 404) {
        throw new TarballFetchError("Repository tarball not found.", 404, "tarball_not_found");
      }
      if (res.status === 403 || res.status === 429) {
        throw new TarballFetchError("GitHub rate limit reached while downloading repository tarball.", res.status, "github_rate_limit");
      }
      throw new TarballFetchError(`GitHub returned HTTP ${res.status} for tarball download.`, 502, "tarball_fetch_failed");
    }

    const contentLengthHeader = res.headers?.get?.("content-length");
    if (contentLengthHeader) {
      const len = Number(contentLengthHeader);
      if (Number.isFinite(len) && len > limits.maxCompressedBytes * 2) {
        // Note: allow up to limits checks cleanly during streaming if slightly above, or reject extreme sizes upfront
        throw new TarballFetchError(
          `Repository tarball exceeds compressed size ceiling (${limits.maxCompressedBytes} bytes).`,
          413,
          "tarball_too_large"
        );
      }
    }

    if (!res.body) {
      throw new TarballFetchError("Tarball response had no readable stream body.", 502, "tarball_empty_body");
    }

    const nodeReadable = Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream);
    return await extractTarballStream(nodeReadable, limits, { signal: controller.signal });
  } catch (err: any) {
    if (options.signal?.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    if (timedOut) {
      throw new TarballFetchError(
        `Tarball fetch/extraction timed out after ${Math.round(limits.timeoutMs / 1000)}s.`,
        504,
        "tarball_timeout"
      );
    }
    throw err;
  } finally {
    clearTimeout(timerId);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}
