import { describe, it, expect } from "vitest";
import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { Readable } from "node:stream";
import tarStream from "tar-stream";
import {
  extractTarballStream,
  fetchAndExtractRepoTarball,
  resolveTarballLimits,
  sanitizeTarEntryPath,
} from "../src/lib/index/tarballFetcher.ts";

function buildTarGzBuffer(entries) {
  return new Promise((resolve, reject) => {
    const pack = tarStream.pack();
    for (const item of entries) {
      if (item.type === "symlink" || item.type === "link") {
        pack.entry({ name: item.name, type: item.type, linkname: item.linkname || "/etc/passwd" });
      } else {
        const body = Buffer.isBuffer(item.content) ? item.content : Buffer.from(item.content || "", "utf8");
        pack.entry({ name: item.name, type: item.type || "file", size: body.length }, body);
      }
    }
    pack.finalize();
    const chunks = [];
    const gzip = zlib.createGzip();
    pack.pipe(gzip);
    gzip.on("data", (c) => chunks.push(c));
    gzip.on("end", () => resolve(Buffer.concat(chunks)));
    gzip.on("error", reject);
  });
}

describe("M3.1 Tarball Security, Zip-Slip, Symlinks & Limits", () => {
  it("sanitizes GitHub archive root prefixes and rejects path traversal", () => {
    expect(sanitizeTarEntryPath("owner-repo-sha/src/index.js")).toEqual({
      safe: true,
      relativePath: "src/index.js",
      isTopRootFile: false,
    });
    expect(sanitizeTarEntryPath("owner-repo-sha/../etc/passwd").safe).toBe(false);
    expect(sanitizeTarEntryPath("../../secret.js").safe).toBe(false);
    expect(sanitizeTarEntryPath("/abs/path/file.js").safe).toBe(false);
    expect(sanitizeTarEntryPath("owner-repo-sha/src\\win.js").safe).toBe(false);
  });

  it("blocks zip-slip, symlinks, .env/keys, binaries, and node_modules while retaining source/config files", async () => {
    const gz = await buildTarGzBuffer([
      { name: "acme-app-123/src/index.js", content: "export const ok = 1;\n" },
      { name: "acme-app-123/tsconfig.json", content: '{"compilerOptions":{"baseUrl":"."}}' },
      { name: "acme-app-123/.env", content: "SECRET=should_never_be_extracted\n" },
      { name: "acme-app-123/keys/prod.pem", content: "-----BEGIN PRIVATE KEY-----" },
      { name: "acme-app-123/node_modules/pkg/index.js", content: "module.exports = 1;" },
      { name: "acme-app-123/assets/logo.png", content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]) },
      { name: "acme-app-123/src/binblob.js", content: Buffer.from([0x61, 0x00, 0x62]) },
      { name: "acme-app-123/evil-symlink.js", type: "symlink", linkname: "/etc/shadow" },
      { name: "acme-app-123/evil-hardlink.js", type: "link", linkname: "/etc/passwd" },
      { name: "acme-app-123/../escape.js", content: "console.log('pwn');" },
    ]);

    const limits = resolveTarballLimits({});
    const res = await extractTarballStream(Readable.from(gz), limits);

    expect(res.sourceFiles.map((f) => f.path)).toEqual(["src/index.js"]);
    expect(res.configFiles.has("tsconfig.json")).toBe(true);
    expect(res.stats.skippedSensitiveFilesCount).toBe(2); // .env + prod.pem
    expect(res.stats.skippedBinaryCount).toBe(2); // logo.png + binblob.js
    expect(res.stats.skippedSecurityEntriesCount).toBe(3); // symlink + hardlink + ../escape.js
    expect(res.partial).toBe(true);
    expect(res.partialReasons).toContain("suspicious_archive_paths_skipped");
  });

  it("enforces maxFileBytes, maxSourceFiles, and maxExtractedBytes caps honestly with partial: true", async () => {
    const gz = await buildTarGzBuffer([
      { name: "acme-app-123/src/huge.js", content: "a".repeat(500) },
      { name: "acme-app-123/src/a.js", content: "export const a = 1;" },
      { name: "acme-app-123/src/b.js", content: "export const b = 2;" },
      { name: "acme-app-123/src/c.js", content: "export const c = 3;" },
    ]);

    const res = await extractTarballStream(Readable.from(gz), {
      maxCompressedBytes: 1024 * 1024,
      maxExtractedBytes: 1024 * 1024,
      maxSourceFiles: 2,
      maxFileBytes: 200,
      timeoutMs: 5000,
    });

    expect(res.partial).toBe(true);
    expect(res.stats.skippedOversizedCount).toBe(1);
    expect(res.sourceFiles.map((f) => f.path)).toEqual(["src/a.js", "src/b.js"]);
    expect(res.partialReasons).toContain("oversized_files_skipped");
    expect(res.partialReasons).toContain("max_source_files_reached");
  });

  it("stops streaming compressed tarballs exceeding maxCompressedBytes", async () => {
    const uncompressible = crypto.randomBytes(4096).toString("base64");
    const gz = await buildTarGzBuffer([
      { name: "acme-app-123/src/a.js", content: uncompressible },
    ]);
    expect(gz.length).toBeGreaterThan(512);

    const res = await extractTarballStream(Readable.from(gz), {
      maxCompressedBytes: 512,
      maxExtractedBytes: 1024 * 1024,
      maxSourceFiles: 100,
      maxFileBytes: 100_000,
      timeoutMs: 5000,
    });

    expect(res.partial).toBe(true);
    expect(res.partialReasons).toContain("tarball_compressed_limit_reached");
  });

  it("enforces maxExtractedBytes independently on highly compressible payloads and timeoutMs on stalled streams", async () => {
    // Highly compressible repeats fit well under maxCompressedBytes yet exceed maxExtractedBytes
    const gzBombLike = await buildTarGzBuffer([
      { name: "acme-app-123/src/a.js", content: "A".repeat(4000) },
      { name: "acme-app-123/src/b.js", content: "B".repeat(4000) },
    ]);
    expect(gzBombLike.length).toBeLessThan(1000);

    const extractedLimitRes = await extractTarballStream(Readable.from(gzBombLike), {
      maxCompressedBytes: 50_000,
      maxExtractedBytes: 2_500,
      maxSourceFiles: 100,
      maxFileBytes: 10_000,
      timeoutMs: 5000,
    });

    expect(extractedLimitRes.partial).toBe(true);
    expect(extractedLimitRes.partialReasons).toContain("max_extracted_bytes_reached");

    // Timeout enforcement cleanly aborts stalled fetch/tarball streams
    await expect(
      fetchAndExtractRepoTarball("acme", "stalled", "main", {
        limits: { timeoutMs: 30 },
        fetchFn: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          }),
      })
    ).rejects.toMatchObject({
      status: 504,
      code: "tarball_timeout",
    });
  });
});
