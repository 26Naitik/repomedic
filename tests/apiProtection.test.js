import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import healthHandlerDefault, { createHealthHandler } from "../api/health.ts";
import usageHandlerDefault, { createUsageHandler } from "../api/usage.ts";
import { createExplainHandler } from "../api/explain.ts";
import { buildExplainCacheKey } from "../src/lib/explain/promptAndValidator.ts";
import {
  InMemoryRedisStore,
  InMemorySlidingWindowLimiter,
  getDailyUsageReport,
  reconcileDailyBudget,
  reserveDailyBudget,
} from "../src/lib/protection/redisProtection.ts";

function createMockReq({
  method = "GET",
  headers = {},
  body = undefined,
  url = "/api/test",
  query = undefined,
} = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers;
  req.url = url;
  req.query = query;
  req.body = body;
  req.socket = { remoteAddress: "203.0.113.10" };
  return req;
}

function createMockRes() {
  const headers = new Map();
  let ended = false;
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
      ended = true;
      this.writableEnded = true;
    },
    get rawBody() {
      return rawBody;
    },
    jsonBody() {
      return rawBody ? JSON.parse(rawBody) : null;
    },
    isEnded() {
      return ended;
    },
  };
}

describe("Phase 2 API Protection, Security & Budget Controls", () => {
  it("health endpoint exposes config booleans and kill switch state without leaking secrets", async () => {
    expect(typeof healthHandlerDefault).toBe("function");
    expect(typeof usageHandlerDefault).toBe("function");

    const env = {
      LLM_PROVIDER: "google",
      LLM_API_KEY: "AIza-super-secret-value-never-leak",
      LLM_MODEL_FAST: "gemini-fast-configured",
      LLM_MODEL_REASON: "gemini-reason-configured",
      LLM_KILL_SWITCH: "true",
      UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "upstash-secret-token-never-leak",
      USAGE_ADMIN_TOKEN: "admin-secret-token-at-least-16-chars",
      GITHUB_SERVER_TOKEN: "ghp_serversecretneverleak123456",
      ALLOWED_ORIGINS: "https://repomedic.example",
    };

    const handler = createHealthHandler({ env });
    const req = createMockReq({
      method: "GET",
      headers: { origin: "https://repomedic.example" },
    });
    const res = createMockRes();
    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.getHeader("access-control-allow-origin")).toBe("https://repomedic.example");
    expect(res.getHeader("cache-control")).toContain("no-store");

    const json = res.jsonBody();
    expect(json.ok).toBe(true);
    expect(json.data.status).toBe("degraded_kill_switch");
    expect(json.data.llm.killSwitchActive).toBe(true);
    expect(json.data.llm.fastModel).toBe("gemini-fast-configured");
    expect(res.rawBody).not.toContain("AIza");
    expect(res.rawBody).not.toContain("upstash-secret");
    expect(res.rawBody).not.toContain("ghp_serversecret");
    expect(res.rawBody).not.toContain("admin-secret-token");
  });

  it("enforces strict ALLOWED_ORIGINS CORS allowlist", async () => {
    const env = { ALLOWED_ORIGINS: "https://repomedic-ai.vercel.app" };
    const handler = createHealthHandler({ env });

    const badReq = createMockReq({
      method: "GET",
      headers: { origin: "https://evil-attacker.example" },
    });
    const badRes = createMockRes();
    await handler(badReq, badRes);
    expect(badRes.statusCode).toBe(403);
    expect(badRes.jsonBody().error.code).toBe("cors_origin_denied");
  });

  it("/api/usage fails closed when USAGE_ADMIN_TOKEN is missing or wrong, and reports spend when authorized", async () => {
    const redis = new InMemoryRedisStore(() => Date.parse("2026-06-01T12:00:00Z"));

    const noTokenHandler = createUsageHandler({ env: {}, redis });
    const res503 = createMockRes();
    await noTokenHandler(createMockReq({ method: "GET" }), res503);
    expect(res503.statusCode).toBe(503);
    expect(res503.jsonBody().error.code).toBe("usage_admin_unconfigured");

    const env = {
      USAGE_ADMIN_TOKEN: "super-strong-usage-admin-secret",
      LLM_DAILY_BUDGET_USD: "2",
    };
    const handler = createUsageHandler({
      env,
      redis,
      nowFn: () => Date.parse("2026-06-01T12:00:00Z"),
    });

    const res401 = createMockRes();
    await handler(
      createMockReq({
        method: "GET",
        headers: { authorization: "Bearer wrong-token" },
      }),
      res401
    );
    expect(res401.statusCode).toBe(401);

    // Spend $1.70 (85% of $2 daily cap)
    await reserveDailyBudget(redis, {
      reserveMicrodollars: 1_700_000,
      dailyBudgetUsd: 2,
      dateKey: "2026-06-01",
    });
    await reconcileDailyBudget(redis, {
      reservedMicrodollars: 1_700_000,
      actualMicrodollars: 1_700_000,
      inputTokens: 1200,
      outputTokens: 450,
      dailyBudgetUsd: 2,
      dateKey: "2026-06-01",
    });

    const res200 = createMockRes();
    await handler(
      createMockReq({
        method: "GET",
        headers: { authorization: "Bearer super-strong-usage-admin-secret" },
        url: "/api/usage?date=2026-06-01",
      }),
      res200
    );
    expect(res200.statusCode).toBe(200);
    const body = res200.jsonBody();
    expect(body.data.spentMicrodollars).toBe(1_700_000);
    expect(body.data.spentUsd).toBe(1.7);
    expect(body.data.utilizationPct).toBe(85);
    expect(body.data.alertTriggered80Pct).toBe(true);
    expect(body.data.llmRequestsCount).toBe(1);
    expect(body.data.inputTokens).toBe(1200);
    expect(body.data.outputTokens).toBe(450);
  });

  it("enforces atomic microdollar reservation cap under concurrent calls and 80% alert single trigger", async () => {
    const redis = new InMemoryRedisStore();
    const dateKey = "2026-06-02";

    // Cap = $1.00 = 1_000_000 microdollars; 3 concurrent $0.45 reservations -> only 2 allowed
    const results = await Promise.all([
      reserveDailyBudget(redis, { reserveMicrodollars: 450_000, dailyBudgetUsd: 1, dateKey }),
      reserveDailyBudget(redis, { reserveMicrodollars: 450_000, dailyBudgetUsd: 1, dateKey }),
      reserveDailyBudget(redis, { reserveMicrodollars: 450_000, dailyBudgetUsd: 1, dateKey }),
    ]);

    const allowedCount = results.filter((r) => r.allowed).length;
    expect(allowedCount).toBe(2);

    const firstReconcile = await reconcileDailyBudget(redis, {
      reservedMicrodollars: 450_000,
      actualMicrodollars: 400_000,
      inputTokens: 100,
      outputTokens: 50,
      dailyBudgetUsd: 1,
      dateKey,
    });
    // Remaining after first reconcile: 450k + 400k = 850k (>= 80% of 1M) -> alertTriggered80Pct = true
    expect(firstReconcile.alertTriggered80Pct).toBe(true);

    const secondReconcile = await reconcileDailyBudget(redis, {
      reservedMicrodollars: 450_000,
      actualMicrodollars: 410_000,
      inputTokens: 100,
      outputTokens: 50,
      dailyBudgetUsd: 1,
      dateKey,
    });
    // Already alerted once today -> false on subsequent call
    expect(secondReconcile.alertTriggered80Pct).toBe(false);

    const report = await getDailyUsageReport(redis, { dateKey, dailyBudgetUsd: 1 });
    expect(report.spentMicrodollars).toBe(810_000);
    expect(report.alertTriggered80Pct).toBe(true);
  });

  it("blocks /api/explain with 503 when LLM_KILL_SWITCH is active and 429 on IP rate limit", async () => {
    const redis = new InMemoryRedisStore();
    const ratelimit = new InMemorySlidingWindowLimiter(1, 60_000);

    const killHandler = createExplainHandler({
      env: { LLM_KILL_SWITCH: "true" },
      redis,
      ratelimit,
    });
    const killRes = createMockRes();
    await killHandler(
      createMockReq({ method: "POST", body: { repoUrl: "https://github.com/facebook/react" } }),
      killRes
    );
    expect(killRes.statusCode).toBe(503);
    expect(killRes.jsonBody().error.code).toBe("llm_kill_switch_active");

    const env = {
      LLM_MODEL_FAST: "model-fast-test",
      LLM_API_KEY: "test-key",
    };
    const rateLimitedHandler = createExplainHandler({
      env,
      redis,
      ratelimit,
      evidenceDeps: {
        analyzeRepoFn: vi.fn().mockRejectedValue(new Error("boom")),
      },
    });

    const firstRes = createMockRes();
    await rateLimitedHandler(
      createMockReq({ method: "POST", body: { repoUrl: "https://github.com/facebook/react" } }),
      firstRes
    );
    const secondRes = createMockRes();
    await rateLimitedHandler(
      createMockReq({ method: "POST", body: { repoUrl: "https://github.com/facebook/react" } }),
      secondRes
    );
    expect(secondRes.statusCode).toBe(429);
    expect(secondRes.jsonBody().error.code).toBe("rate_limit_exceeded");
    expect(Number(secondRes.getHeader("retry-after"))).toBeGreaterThanOrEqual(1);
  });

  it("varies explain cache keys across provider, modelId, config digest, promptVersion, scoringVersion, and commit SHA", () => {
    const base = {
      provider: "google",
      modelId: "model-a",
      modelConfigDigest: "cfg1",
      promptVersion: "v1",
      scoringVersion: "2.0",
      resolvedCommitSha: "abc123",
      repoKey: "owner/repo",
      mode: "fast",
    };
    const kBase = buildExplainCacheKey(base);
    expect(buildExplainCacheKey({ ...base, modelId: "model-b" })).not.toBe(kBase);
    expect(buildExplainCacheKey({ ...base, modelConfigDigest: "cfg2" })).not.toBe(kBase);
    expect(buildExplainCacheKey({ ...base, promptVersion: "v2" })).not.toBe(kBase);
    expect(buildExplainCacheKey({ ...base, scoringVersion: "2.1" })).not.toBe(kBase);
    expect(buildExplainCacheKey({ ...base, resolvedCommitSha: "def456" })).not.toBe(kBase);
    expect(buildExplainCacheKey({ ...base, mode: "reasoning" })).not.toBe(kBase);
  });

  it("fails closed with 503 protection_unavailable when Redis rate limiter or budget throws, and prefers Vercel IP header", async () => {
    const brokenLimiter = {
      limit: vi.fn().mockRejectedValue(new Error("ECONNREFUSED redis")),
    };
    const brokenRedis = {
      get: vi.fn().mockRejectedValue(new Error("Redis down")),
      set: vi.fn(),
      del: vi.fn(),
      incrby: vi.fn(),
      expire: vi.fn(),
      eval: vi.fn().mockRejectedValue(new Error("Redis down")),
      mget: vi.fn().mockRejectedValue(new Error("Redis down")),
    };
    const llmSpy = vi.fn();

    const explainFailHandler = createExplainHandler({
      env: {
        LLM_MODEL_FAST: "gemini-fast-env",
        LLM_API_KEY: "test-key",
      },
      redis: brokenRedis,
      ratelimit: brokenLimiter,
      createLlmAdapterFn: () => ({
        config: {
          provider: "google",
          modelId: "gemini-fast-env",
          mode: "fast",
          temperature: 0.2,
          maxOutputTokens: 1800,
          timeoutMs: 25000,
          modelConfigDigest: "cfg",
          inputCostMicrodollarsPer1MTokens: 300000,
          outputCostMicrodollarsPer1MTokens: 2500000,
        },
        generateStructuredExplain: llmSpy,
      }),
    });

    const resExplain = createMockRes();
    await explainFailHandler(
      createMockReq({ method: "POST", body: { repoUrl: "https://github.com/acme/demo" } }),
      resExplain
    );
    expect(resExplain.statusCode).toBe(503);
    expect(resExplain.jsonBody().error.code).toBe("protection_unavailable");
    expect(llmSpy).not.toHaveBeenCalled();

    const usageFailHandler = createUsageHandler({
      env: { USAGE_ADMIN_TOKEN: "super-strong-usage-admin-secret" },
      redis: brokenRedis,
    });
    const resUsage = createMockRes();
    await usageFailHandler(
      createMockReq({
        method: "GET",
        headers: { authorization: "Bearer super-strong-usage-admin-secret" },
      }),
      resUsage
    );
    expect(resUsage.statusCode).toBe(503);
    expect(resUsage.jsonBody().error.code).toBe("redis_unavailable");

    // Verify rotating X-Forwarded-For does NOT bypass limiter when x-vercel-forwarded-for is fixed
    const memRedis = new InMemoryRedisStore();
    const memLimiter = new InMemorySlidingWindowLimiter(1, 60_000);
    const spoofTestHandler = createExplainHandler({
      env: { LLM_MODEL_FAST: "gemini-fast-env", LLM_API_KEY: "k" },
      redis: memRedis,
      ratelimit: memLimiter,
      evidenceDeps: { analyzeRepoFn: vi.fn().mockRejectedValue(new Error("stop")) },
    });

    const r1 = createMockRes();
    await spoofTestHandler(
      createMockReq({
        method: "POST",
        headers: {
          "x-vercel-forwarded-for": "198.51.100.1",
          "x-forwarded-for": "1.1.1.1",
        },
        body: { repoUrl: "https://github.com/acme/demo" },
      }),
      r1
    );
    const r2 = createMockRes();
    await spoofTestHandler(
      createMockReq({
        method: "POST",
        headers: {
          "x-vercel-forwarded-for": "198.51.100.1",
          "x-forwarded-for": "2.2.2.2",
        },
        body: { repoUrl: "https://github.com/acme/demo" },
      }),
      r2
    );
    expect(r2.statusCode).toBe(429);
    expect(r2.jsonBody().error.code).toBe("rate_limit_exceeded");
  });
});
