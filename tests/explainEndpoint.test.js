import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createExplainHandler } from "../api/explain.ts";
import { GHError } from "../src/services/githubApi.js";
import { createGoogleGeminiAdapter } from "../src/lib/llm/adapter.ts";
import { hashClientIp } from "../src/lib/api/http.ts";
import {
  getUtcDateKey,
  InMemoryRedisStore,
  InMemorySlidingWindowLimiter,
  getDailyUsageReport,
  reserveDailyBudget,
  resolveActiveBudgetTargets,
} from "../src/lib/protection/redisProtection.ts";

function makeReq(body, headers = {}) {
  const req = new EventEmitter();
  req.method = "POST";
  req.headers = headers;
  req.url = "/api/explain";
  req.body = body;
  req.socket = { remoteAddress: "198.51.100.7" };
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
    jsonBody() {
      return rawBody ? JSON.parse(rawBody) : null;
    },
  };
}

function makeRawRepo(overrides = {}) {
  return {
    owner: "acme",
    repo: "demo",
    repoName: "acme/demo",
    repoUrl: "https://github.com/acme/demo",
    description: "Demo repo",
    stars: 42,
    forks: 5,
    openIssues: 1,
    watchers: 10,
    language: "JavaScript",
    license: "MIT",
    isPrivate: false,
    isFork: false,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2026-05-01T00:00:00.000Z",
    pushedAt: "2026-05-15T00:00:00.000Z",
    defaultBranch: "main",
    size: 120,
    topics: ["tooling"],
    homepage: null,
    ownerLogin: "acme",
    ownerAvatar: "https://example.com/a.png",
    ownerType: "Organization",
    techStack: [{ name: "JavaScript", bytes: 1000, pct: 100 }],
    contributorList: [{ login: "alice", contributions: 20 }],
    totalContributors: 1,
    contributorCountDetail: "exact",
    contributorsHasNext: false,
    recentCommits: [{ sha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111", commit: { author: { name: "Alice" } } }],
    lastCommitSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
    weeklyActivity: [1, 2, 1, 0],
    commitActivityStatus: "available",
    commitActivityDetail: "available",
    fileTree: [
      { path: "package.json", type: "blob", size: 200 },
      { path: "package-lock.json", type: "blob", size: 1000 },
      { path: "src/index.js", type: "blob", size: 300 },
      { path: "tests/app.test.js", type: "blob", size: 300 },
      { path: ".github/workflows/ci.yml", type: "blob", size: 250 },
    ],
    fileTreeState: "complete",
    fileTreeTruncated: false,
    readmeText: "# Demo",
    availability: {
      readme: "available",
      fileTree: "available",
      commitActivity: "available",
      contributors: "available",
      recentCommits: "available",
      techStack: "available",
      description: "available",
      license: "available",
      topics: "available",
      homepage: "missing_or_null",
      stars: "available",
      forks: "available",
      openIssues: "available",
      size: "available",
      isFork: "available",
      pushedAt: "available",
    },
    dependencyInventory: {
      status: "available",
      reason: null,
      lockfiles: [{ path: "package-lock.json", ecosystem: "npm" }],
      dependencies: [],
      pinnedCount: 0,
      unpinnedCount: 0,
    },
    fetchedAtMs: Date.parse("2026-06-01T10:00:00Z"),
    ...overrides,
  };
}

function validLlmJsonText() {
  return JSON.stringify({
    summary: "acme/demo has strong structural hygiene and zero known lockfile vulnerabilities.",
    topRisks: [
      {
        title: "Single-maintainer contributor concentration",
        severity: "medium",
        category: "maintenance",
        explanation: "Repository relies on a single contributor according to bus factor evidence.",
        evidenceIds: ["maint_bus_factor"],
      },
    ],
    remediationPlan: [
      {
        priority: 1,
        action: "Document contributor onboarding in repository governance files",
        rationale: "Reduces reliance on a single contributor.",
        effort: "low",
        category: "maintenance",
        evidenceIds: ["maint_bus_factor", "score_health"],
      },
    ],
    verificationChecklist: [
      {
        check: "Confirm test and CI presence in `tests/app.test.js`",
        evidenceIds: ["arch_overview"],
      },
    ],
  });
}

describe("POST /api/explain end-to-end protection and grounding", () => {
  const baseEnv = {
    LLM_PROVIDER: "google",
    LLM_API_KEY: "test-gemini-key",
    LLM_MODEL_FAST: "gemini-fast-env",
    LLM_MODEL_REASON: "gemini-reason-env",
    LLM_DAILY_BUDGET_USD: "2",
    GITHUB_SERVER_TOKEN: "ghp_server_only_token",
  };

  it("fails cleanly with 503 when LLM model env var is missing (never hardcodes models)", async () => {
    const redis = new InMemoryRedisStore();
    const ratelimit = new InMemorySlidingWindowLimiter(10, 60_000);
    const handler = createExplainHandler({
      env: { LLM_PROVIDER: "google", LLM_API_KEY: "k" },
      redis,
      ratelimit,
    });

    const res = createMockResponseHelper();
    await handler(makeReq({ repoUrl: "https://github.com/acme/demo", mode: "fast" }), res);
    expect(res.statusCode).toBe(503);
    expect(res.jsonBody().error.code).toBe("llm_unconfigured");
  });

  it("strictly rejects private repositories with 403 before calling LLM", async () => {
    const redis = new InMemoryRedisStore();
    const ratelimit = new InMemorySlidingWindowLimiter(10, 60_000);
    const generateSpy = vi.fn();

    const handler = createExplainHandler({
      env: baseEnv,
      redis,
      ratelimit,
      createLlmAdapterFn: (mode) =>
        createGoogleGeminiAdapter(mode, {
          env: baseEnv,
          generateContentFn: generateSpy,
        }),
      evidenceDeps: {
        analyzeRepoFn: vi.fn().mockImplementation(async () => {
          throw new GHError(403, "Private repo", "/repos/acme/secret", {
            code: "private_repo_unsupported",
          });
        }),
      },
    });

    const res = makeRes();
    await handler(makeReq({ repoUrl: "https://github.com/acme/secret", mode: "fast" }), res);
    expect(res.statusCode).toBe(403);
    expect(res.jsonBody().error.code).toBe("private_repo_unsupported");
    expect(generateSpy).not.toHaveBeenCalled();
  });

  it("serves $0 cache hits on identical repo/commit/mode and respects cache invalidation on new SHA", async () => {
    const fixedNow = Date.parse("2026-06-01T10:00:00Z");
    const redis = new InMemoryRedisStore(() => fixedNow);
    const ratelimit = new InMemorySlidingWindowLimiter(20, 60_000, () => fixedNow);

    let currentSha = "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111";
    const generateSpy = vi.fn().mockResolvedValue({
      text: validLlmJsonText(),
      usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 400, totalTokenCount: 1900 },
    });

    const handler = createExplainHandler({
      env: baseEnv,
      redis,
      ratelimit,
      nowFn: () => fixedNow,
      createLlmAdapterFn: (mode) =>
        createGoogleGeminiAdapter(mode, {
          env: baseEnv,
          generateContentFn: generateSpy,
        }),
      evidenceDeps: {
        analyzeRepoFn: vi.fn().mockImplementation(async () =>
          makeRawRepo({ lastCommitSha: currentSha })
        ),
        scanOsvFn: vi.fn().mockResolvedValue({
          vulnerabilityScan: { status: "completed", queriedPackages: 0, unpinnedPackages: 0, advisoryCount: 0 },
          vulnerabilities: [],
        }),
        fetchScorecardFn: vi.fn().mockResolvedValue({
          status: "verified",
          score: 7.5,
          evaluatedChecks: 5,
          inconclusiveChecks: 0,
          checks: [],
        }),
        fetchMaintenanceFn: vi.fn().mockResolvedValue({ detailsStatus: "completed", endpoints: {} }),
      },
    });

    // 1. Fresh miss
    const res1 = makeRes();
    await handler(makeReq({ repoUrl: "https://github.com/acme/demo", mode: "fast" }), res1);
    expect(res1.statusCode).toBe(200);
    const body1 = res1.jsonBody();
    expect(body1.ok).toBe(true);
    expect(body1.data.cached).toBe(false);
    expect(body1.data.modelId).toBe("gemini-fast-env");
    expect(body1.data.explanation.evidenceLevel).toBe("AI_HYPOTHESIS");
    expect(body1.data.telemetry.costMicrodollars).toBeGreaterThan(0);
    expect(generateSpy).toHaveBeenCalledTimes(1);

    // 2. Cache hit -> $0 cost, LLM NOT called again
    const res2 = makeRes();
    await handler(makeReq({ repoUrl: "https://github.com/acme/demo", mode: "fast" }), res2);
    expect(res2.statusCode).toBe(200);
    const body2 = res2.jsonBody();
    expect(body2.data.cached).toBe(true);
    expect(body2.data.telemetry.costMicrodollars).toBe(0);
    expect(generateSpy).toHaveBeenCalledTimes(1);

    // 3. New commit SHA -> cache miss -> invokes LLM again
    currentSha = "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222";
    const res3 = makeRes();
    await handler(makeReq({ repoUrl: "https://github.com/acme/demo", mode: "fast" }), res3);
    expect(res3.statusCode).toBe(200);
    expect(res3.jsonBody().data.cached).toBe(false);
    expect(generateSpy).toHaveBeenCalledTimes(2);
  });

  it("releases reserved budget if Gemini provider throws, and blocks when daily budget is exhausted", async () => {
    const fixedNow = Date.parse("2026-06-01T10:00:00Z");
    const redis = new InMemoryRedisStore(() => fixedNow);
    const ratelimit = new InMemorySlidingWindowLimiter(20, 60_000, () => fixedNow);

    const failingHandler = createExplainHandler({
      env: baseEnv,
      redis,
      ratelimit,
      nowFn: () => fixedNow,
      createLlmAdapterFn: (mode) =>
        createGoogleGeminiAdapter(mode, {
          env: baseEnv,
          generateContentFn: vi.fn().mockRejectedValue(new Error("Upstream outage")),
        }),
      evidenceDeps: {
        analyzeRepoFn: vi.fn().mockResolvedValue(makeRawRepo()),
        scanOsvFn: vi.fn().mockResolvedValue({
          vulnerabilityScan: { status: "completed", queriedPackages: 0, unpinnedPackages: 0, advisoryCount: 0 },
          vulnerabilities: [],
        }),
        fetchScorecardFn: vi.fn().mockResolvedValue({ status: "not_scored", checks: [] }),
        fetchMaintenanceFn: vi.fn().mockResolvedValue({ detailsStatus: "completed", endpoints: {} }),
      },
    });

    const failRes = makeRes();
    await failingHandler(makeReq({ repoUrl: "https://github.com/acme/demo" }), failRes);
    expect(failRes.statusCode).toBe(502);

    const afterFailureUsage = await getDailyUsageReport(redis, {
      dateKey: "2026-06-01",
      dailyBudgetUsd: 2,
    });
    expect(afterFailureUsage.spentMicrodollars).toBe(0);

    // Exhaust budget completely
    await reserveDailyBudget(redis, {
      reserveMicrodollars: 2_000_000,
      dailyBudgetUsd: 2,
      dateKey: "2026-06-01",
    });

    const budgetRes = makeRes();
    await failingHandler(makeReq({ repoUrl: "https://github.com/acme/demo" }), budgetRes);
    expect(budgetRes.statusCode).toBe(429);
    expect(budgetRes.jsonBody().error.code).toBe("daily_budget_exceeded");
  });

  it("Block 1: enforces per-IP LLM spend cap on /api/explain cleanly without exhausting global budget for another IP", async () => {
    const redis = new InMemoryRedisStore(() => new Date("2026-12-28T12:00:00Z").getTime());
    const perIpEnv = {
      ...baseEnv,
      LLM_DAILY_BUDGET_USD: "2.00",
      LLM_PER_IP_DAILY_BUDGET_USD: "0.0001", // 100 microdollars: smaller than reservation!
    };
    const handler = createExplainHandler({
      env: perIpEnv,
      redis,
      ratelimit: { limit: async () => ({ success: true, limit: 10, remaining: 9, reset: 0 }) },
      nowFn: () => new Date("2026-12-28T12:00:00Z").getTime(),
      createLlmAdapterFn: (mode) =>
        createGoogleGeminiAdapter(mode, {
          env: perIpEnv,
          generateContentFn: vi.fn().mockResolvedValue({
            text: validLlmJsonText(),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
          }),
        }),
      evidenceDeps: {
        analyzeRepoFn: vi.fn().mockResolvedValue(makeRawRepo()),
        scanOsvFn: vi.fn().mockResolvedValue({
          vulnerabilityScan: { status: "completed", queriedPackages: 0, unpinnedPackages: 0, advisoryCount: 0 },
          vulnerabilities: [],
        }),
        fetchScorecardFn: vi.fn().mockResolvedValue({ status: "not_scored", checks: [] }),
        fetchMaintenanceFn: vi.fn().mockResolvedValue({ detailsStatus: "completed", endpoints: {} }),
      },
    });

    const resIp = makeRes();
    const reqIp = makeReq({ repoUrl: "https://github.com/acme/demo" });
    reqIp.headers["x-vercel-forwarded-for"] = "203.0.113.42";
    await handler(reqIp, resIp);
    expect(resIp.statusCode).toBe(429);
    expect(resIp.jsonBody().error.code).toBe("ip_daily_budget_exceeded");

    const usage = await getDailyUsageReport(redis, {
      dateKey: "2026-12-28",
      dailyBudgetUsd: 2.0,
    });
    expect(usage.spentMicrodollars).toBe(0);
  });

  it("Block 1: enforces per-user LLM spend cap on /api/explain without partial counter mutation", async () => {
    const fixedNow = new Date("2026-12-28T12:00:00Z").getTime();
    const dateKey = getUtcDateKey(fixedNow);
    const redis = new InMemoryRedisStore(() => fixedNow);
    const generateSpy = vi.fn();
    const userId = "user-explain-cap-1";
    const ip = "203.0.113.43";
    const perUserEnv = {
      ...baseEnv,
      LLM_DAILY_BUDGET_USD: "2.00",
      LLM_PER_IP_DAILY_BUDGET_USD: "1.00",
      LLM_PER_USER_DAILY_BUDGET_USD: "0.0001",
    };

    const handler = createExplainHandler({
      env: perUserEnv,
      redis,
      ratelimit: { limit: async () => ({ success: true, limit: 10, remaining: 9, reset: 0 }) },
      nowFn: () => fixedNow,
      authorizeRepoAccessFn: async () => ({
        owner: "acme",
        repo: "demo",
        repoKey: "acme/demo",
        repoName: "acme/demo",
        repoUrl: "https://github.com/acme/demo",
        defaultBranch: "main",
        isPrivate: false,
        githubRepoId: 100,
        user: { id: userId, githubUserId: 1000, login: "carol", aiCodeProcessingConsentAt: null },
        installation: null,
        githubToken: null,
        aiAllowed: true,
        allowOsvLookup: true,
        allowScorecard: true,
        allowSharedRedisCache: true,
        requiresDbIsolation: false,
      }),
      createLlmAdapterFn: (mode) =>
        createGoogleGeminiAdapter(mode, {
          env: perUserEnv,
          generateContentFn: generateSpy,
        }),
      evidenceDeps: {
        analyzeRepoFn: vi.fn().mockResolvedValue(makeRawRepo()),
        scanOsvFn: vi.fn().mockResolvedValue({
          vulnerabilityScan: { status: "completed", queriedPackages: 0, unpinnedPackages: 0, advisoryCount: 0 },
          vulnerabilities: [],
        }),
        fetchScorecardFn: vi.fn().mockResolvedValue({ status: "not_scored", checks: [] }),
        fetchMaintenanceFn: vi.fn().mockResolvedValue({ detailsStatus: "completed", endpoints: {} }),
      },
    });

    const resUser = makeRes();
    const reqUser = makeReq({ repoUrl: "https://github.com/acme/demo" });
    reqUser.headers["x-vercel-forwarded-for"] = ip;
    await handler(reqUser, resUser);
    expect(resUser.statusCode).toBe(429);
    expect(resUser.jsonBody().error.code).toBe("user_daily_budget_exceeded");
    expect(generateSpy).not.toHaveBeenCalled();

    const targets = resolveActiveBudgetTargets(dateKey, 2.0, {
      ipHash: hashClientIp(ip),
      userId,
    });
    for (const target of targets) {
      expect(await redis.get(target.key)).toBeNull();
    }
  });
});

function createMockResponseHelper() {
  return makeRes();
}
