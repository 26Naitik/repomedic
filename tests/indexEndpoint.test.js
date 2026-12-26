import { describe, it, expect, vi } from "vitest";
import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import zlib from "node:zlib";
import { Readable } from "node:stream";
import tarStream from "tar-stream";
import indexHandlerDefault, { createIndexHandler } from "../api/index.ts";
import { extractTarballStream, resolveTarballLimits } from "../src/lib/index/tarballFetcher.ts";
import { buildIndexCacheKey, InMemoryRedisStore, InMemorySlidingWindowLimiter } from "../src/lib/protection/redisProtection.ts";
import { PrivateRepoForbiddenError } from "../src/lib/evidence/builder.ts";
import { INDEX_ANALYZER_VERSION } from "../src/lib/api/contracts.ts";
import { formatMarkdownReport } from "../src/services/markdownExport.js";

function makeReq(body, headers = {}) {
  const req = new EventEmitter();
  req.method = "POST";
  req.headers = headers;
  req.url = "/api/index";
  req.body = body;
  req.socket = { remoteAddress: "198.51.100.22" };
  return req;
}

function makeRes() {
  const headers = new Map();
  let rawBody = "";
  return {
    statusCode: 200,
    writableEnded: false,
    setHeader(k, v) {
      headers.set(k.toLowerCase(), String(v));
    },
    getHeader(k) {
      return headers.get(k.toLowerCase());
    },
    end(chunk = "") {
      if (chunk) rawBody += String(chunk);
      this.writableEnded = true;
    },
    get rawBody() {
      return rawBody;
    },
    jsonBody() {
      return rawBody ? JSON.parse(rawBody) : null;
    },
  };
}

function packTarGz(entries) {
  return new Promise((resolve, reject) => {
    const pack = tarStream.pack();
    for (const entry of entries) {
      const buf = Buffer.from(entry.content, "utf8");
      pack.entry({ name: `acme-demo-aaaa111/${entry.path}`, type: "file", size: buf.length }, buf);
    }
    pack.finalize();
    const chunks = [];
    const gz = zlib.createGzip();
    pack.pipe(gz);
    gz.on("data", (c) => chunks.push(c));
    gz.on("end", () => resolve(Buffer.concat(chunks)));
    gz.on("error", reject);
  });
}

describe("POST /api/index end-to-end protection, caching & AST scanning", () => {
  it("exports Vercel handler and fails closed with 503 when Redis is unconfigured", async () => {
    expect(typeof indexHandlerDefault).toBe("function");
    const handler = createIndexHandler({ env: {} });
    const res = makeRes();
    await handler(makeReq({ repoUrl: "https://github.com/acme/demo" }), res);
    expect(res.statusCode).toBe(503);
    expect(res.jsonBody().error.code).toBe("protection_unconfigured");
  });

  it("rejects private repositories with 403 before downloading tarballs", async () => {
    const redis = new InMemoryRedisStore();
    const ratelimit = new InMemorySlidingWindowLimiter(10, 60_000);
    const tarballSpy = vi.fn();

    const handler = createIndexHandler({
      env: { GITHUB_SERVER_TOKEN: "ghp_server_only_unused" },
      redis,
      ratelimit,
      indexDeps: {
        resolveRepoTargetFn: vi.fn().mockRejectedValue(new PrivateRepoForbiddenError()),
        fetchTarballFn: tarballSpy,
      },
    });

    const res = makeRes();
    await handler(makeReq({ repoUrl: "https://github.com/acme/private-repo" }), res);
    expect(res.statusCode).toBe(403);
    expect(res.jsonBody().error.code).toBe("private_repo_unsupported");
    expect(tarballSpy).not.toHaveBeenCalled();
  });

  it("indexes tarball AST edges, masks secrets in API/Redis, and serves cached repeat scans without re-downloading", async () => {
    const redis = new InMemoryRedisStore();
    const ratelimit = new InMemorySlidingWindowLimiter(10, 60_000);
    const fakeSecret = "ghp_" + "ZxCvBnMaSdFgHjKlQwErTyUiOp1234567890";
    const gz = await packTarGz([
      { path: "src/index.ts", content: 'import { run } from "./runner";\nexport const start = () => run();\n' },
      { path: "src/runner.ts", content: `const token = "${fakeSecret}";\nexport function run() { return eval("1+1"); }\n` },
      { path: ".env", content: "DB_PASS=never_read_this" },
    ]);

    const fetchSpy = vi.fn().mockImplementation(async () =>
      extractTarballStream(Readable.from(gz), resolveTarballLimits({}))
    );

    const handler = createIndexHandler({
      env: {},
      redis,
      ratelimit,
      indexDeps: {
        resolveRepoTargetFn: vi.fn().mockResolvedValue({
          owner: "acme",
          repo: "demo",
          repoKey: "acme/demo",
          repoName: "acme/demo",
          repoUrl: "https://github.com/acme/demo",
          defaultBranch: "main",
          resolvedCommitSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
        }),
        fetchTarballFn: fetchSpy,
      },
    });

    const res1 = makeRes();
    await handler(makeReq({ repoUrl: "https://github.com/acme/demo" }), res1);
    expect(res1.statusCode).toBe(200);
    const body1 = res1.jsonBody();
    expect(body1.ok).toBe(true);
    expect(body1.data.cached).toBe(false);
    expect(body1.data.stats.indexedFilesCount).toBe(2);
    expect(body1.data.stats.skippedSensitiveFilesCount).toBe(1);
    expect(body1.data.stats.importEdgesCount).toBe(1);
    expect(body1.data.stats.secretFindingsCount).toBe(1);
    expect(body1.data.stats.sinkFindingsCount).toBe(1);
    expect(res1.rawBody).not.toContain(fakeSecret);
    expect(res1.rawBody).not.toContain("never_read_this");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Repeat call serves compact Redis cache without calling tarball fetcher
    const res2 = makeRes();
    await handler(makeReq({ repoUrl: "https://github.com/acme/demo" }), res2);
    expect(res2.statusCode).toBe(200);
    expect(res2.jsonBody().data.cached).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("enforces IP rate limit (429) cleanly", async () => {
    const redis = new InMemoryRedisStore();
    const ratelimit = new InMemorySlidingWindowLimiter(1, 60_000);
    const handler = createIndexHandler({
      env: {},
      redis,
      ratelimit,
      indexDeps: {
        resolveRepoTargetFn: vi.fn().mockRejectedValue(new PrivateRepoForbiddenError()),
      },
    });

    const r1 = makeRes();
    await handler(makeReq({ repoUrl: "https://github.com/acme/a" }), r1);
    const r2 = makeRes();
    await handler(makeReq({ repoUrl: "https://github.com/acme/b" }), r2);
    expect(r2.statusCode).toBe(429);
    expect(r2.jsonBody().error.code).toBe("rate_limit_exceeded");
  });

  it("verifies full secret lifecycle (multi-secret line -> API -> Redis cache -> logs -> Markdown) and Redis lock coordination", async () => {
    let fakeNow = Date.parse("2026-06-01T12:00:00Z");
    const redis = new InMemoryRedisStore(() => fakeNow);
    const ratelimit = new InMemorySlidingWindowLimiter(20, 60_000, () => fakeNow);

    const rawSecretA = "ghp_" + "ZxCvBnMaSdFgHjKlQwErTyUiOp1234567890";
    const rawSecretB = "sk_live_" + "9876543210AaBbCcDdEeFfGgHhIi";
    const gz = await packTarGz([
      {
        path: "src/leaks.js",
        content: `const a = "${rawSecretA}", b = "${rawSecretB}";\nexport const ok = true;\n`,
      },
    ]);

    let failFetchOnce = true;
    const lockAcquireSpy = vi.spyOn(redis, "set");
    const logLines = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((msg) => logLines.push(String(msg)));

    const handler = createIndexHandler({
      env: {},
      redis,
      ratelimit,
      nowFn: () => fakeNow,
      indexDeps: {
        resolveRepoTargetFn: vi.fn().mockResolvedValue({
          owner: "acme",
          repo: "sec-life",
          repoKey: "acme/sec-life",
          repoName: "acme/sec-life",
          repoUrl: "https://github.com/acme/sec-life",
          defaultBranch: "main",
          resolvedCommitSha: "cccc3333cccc3333cccc3333cccc3333cccc3333",
        }),
        fetchTarballFn: vi.fn().mockImplementation(async () => {
          if (failFetchOnce) {
            failFetchOnce = false;
            throw new Error("transient failure");
          }
          return extractTarballStream(Readable.from(gz), resolveTarballLimits({}));
        }),
      },
    });

    try {
      const cacheKey = buildIndexCacheKey(
        "acme/sec-life",
        "cccc3333cccc3333cccc3333cccc3333cccc3333",
        INDEX_ANALYZER_VERSION
      );
      const lockKey = `${cacheKey}:lock`;

      // 1. Failed indexing releases lock so subsequent call succeeds cleanly
      const failRes = makeRes();
      await handler(makeReq({ repoUrl: "https://github.com/acme/sec-life" }), failRes);
      expect(failRes.statusCode).toBe(500);
      expect(await redis.get(lockKey)).toBeNull();

      // 2. Concurrent pre-locked request returns 409; once lock expires (TTL 30s), indexing succeeds
      await redis.set(lockKey, "1", { ex: 30, nx: true });
      const conflictRes = makeRes();
      await handler(makeReq({ repoUrl: "https://github.com/acme/sec-life" }), conflictRes);
      expect(conflictRes.statusCode).toBe(409);
      expect(conflictRes.jsonBody().error.code).toBe("index_in_progress");

      fakeNow += 31_000; // lock TTL expired
      const okRes = makeRes();
      await handler(makeReq({ repoUrl: "https://github.com/acme/sec-life" }), okRes);
      expect(okRes.statusCode).toBe(200);
      const okData = okRes.jsonBody().data;

      // Verify secret absent from API response, Redis cache, captured logs, and Markdown export
      const cachedVal = await redis.get(cacheKey);
      const mdReport = formatMarkdownReport({
        repoName: "acme/sec-life",
        repoUrl: "https://github.com/acme/sec-life",
        healthScore: 80,
        riskScore: 20,
        scoringVersion: "2.0",
        architecture: { type: "Single Package", pattern: "Minimal" },
        staticCodeIndex: okData,
      });

      const allBoundaries = [
        okRes.rawBody,
        JSON.stringify(cachedVal),
        logLines.join("\n"),
        mdReport,
      ].join("\n");

      expect(okData.stats.secretFindingsCount).toBe(2);
      expect(allBoundaries).not.toContain(rawSecretA);
      expect(allBoundaries).not.toContain(rawSecretB);
      expect(allBoundaries).toContain("ghp_****...7890");
      expect(allBoundaries).toContain("sk_****...HhIi");

      // 3. Cache hit returns cached result BEFORE calling acquireIndexLock (lockAcquireSpy count unchanged)
      const setCountBeforeCacheHit = lockAcquireSpy.mock.calls.length;
      const hitRes = makeRes();
      await handler(makeReq({ repoUrl: "https://github.com/acme/sec-life" }), hitRes);
      expect(hitRes.statusCode).toBe(200);
      expect(hitRes.jsonBody().data.cached).toBe(true);
      expect(lockAcquireSpy.mock.calls.length).toBe(setCountBeforeCacheHit);

      // 4. Redis failure during cache/lock fails closed with 503 protection_unavailable
      const brokenRedis = {
        get: vi.fn().mockRejectedValue(new Error("Redis connection lost")),
        set: vi.fn(),
        del: vi.fn(),
        incrby: vi.fn(),
        expire: vi.fn(),
        eval: vi.fn(),
        mget: vi.fn(),
      };
      const brokenHandler = createIndexHandler({
        env: {},
        redis: brokenRedis,
        ratelimit: new InMemorySlidingWindowLimiter(10, 60_000),
        indexDeps: {
          resolveRepoTargetFn: vi.fn().mockResolvedValue({
            owner: "acme",
            repo: "sec-life",
            repoKey: "acme/sec-life",
            repoName: "acme/sec-life",
            repoUrl: "https://github.com/acme/sec-life",
            defaultBranch: "main",
            resolvedCommitSha: "cccc3333",
          }),
        },
      });
      const brokenRes = makeRes();
      await brokenHandler(makeReq({ repoUrl: "https://github.com/acme/sec-life" }), brokenRes);
      expect(brokenRes.statusCode).toBe(503);
      expect(brokenRes.jsonBody().error.code).toBe("protection_unavailable");
    } finally {
      logSpy.mockRestore();
      lockAcquireSpy.mockRestore();
    }
  });
});
