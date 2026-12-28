import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createCronHandler } from "../api/cron.ts";
import { createHistoryHandler } from "../api/history.ts";
import {
  CSRF_COOKIE_NAME,
  encryptSealedJson,
  hashOpaqueToken,
  SESSION_COOKIE_NAME,
} from "../src/lib/auth/session.ts";
import {
  CRON_LOCK_KEY,
  runScheduledRescanTick,
} from "../src/lib/cron/cronService.ts";
import {
  InMemoryPhase4Store,
  normalizeRetentionBatchLimit,
  RETENTION_POLICY,
} from "../src/lib/db/repositories.ts";
import { InstallationAccessError } from "../src/lib/githubApp/appAuth.ts";
import {
  InMemoryRedisStore,
  InMemorySlidingWindowLimiter,
} from "../src/lib/protection/redisProtection.ts";

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_CRON_SECRET = "cron-secret-value-at-least-16-chars";

function makeEnv() {
  return {
    SESSION_SECRET: TEST_SECRET,
    CRON_SECRET: TEST_CRON_SECRET,
    GITHUB_APP_ID: "12345",
    GITHUB_APP_CLIENT_ID: "Iv1.test",
    GITHUB_APP_CLIENT_SECRET: "secret",
    GITHUB_APP_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----",
  };
}

function makeReqRes(method, url, body, headers = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { origin: "http://localhost:5173", ...headers };
  req.body = body;
  const res = {
    statusCode: 200,
    writableEnded: false,
    headers: {},
    bodyText: "",
    getHeader(k) {
      return this.headers[k.toLowerCase()];
    },
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    end(txt) {
      this.bodyText = txt || "";
      this.writableEnded = true;
    },
  };
  return { req, res };
}

async function seedUserWithCookie(store, login, githubUserId) {
  const user = await store.upsertUser({ githubUserId, login });
  const sid = `sess-${login}-uuid`;
  await store.createUserSession({
    id: sid,
    userId: user.id,
    tokenHash: hashOpaqueToken(sid),
    expiresAt: new Date(Date.now() + 3600_000),
  });
  const sealed = encryptSealedJson(
    { sid, uid: user.id, exp: Date.now() + 3600_000 },
    { SESSION_SECRET: TEST_SECRET }
  );
  const csrf = `csrf-${login}-1234567890abcdef`;
  const cookieHeader = `${SESSION_COOKIE_NAME}=${encodeURIComponent(sealed)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(csrf)}`;
  return { user, csrf, cookieHeader };
}

describe("M5.4–M5.5 Server History, Trends/Diffs, Tenant-Scoped Deletion & Bounded Cron", () => {
  it("computes trends and diffs safely across complete/partial snapshots and isolates tenant deletion", async () => {
    const store = new InMemoryPhase4Store();
    const alice = await seedUserWithCookie(store, "alice", 11);
    const bob = await seedUserWithCookie(store, "bob", 22);

    const pubRepo = await store.upsertRepository({
      githubRepoId: 500,
      owner: "acme",
      name: "shared-pub",
      isPrivate: false,
      defaultBranch: "main",
    });

    // Alice older completed run vs newer partial run
    const r1 = await store.acquireOrReuseAnalysisRun({
      repositoryId: pubRepo.id,
      commitSha: "1111111",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      triggeredByUserId: alice.user.id,
      nowMs: 1_000_000,
    });
    await store.finalizeAnalysisRun({
      runId: r1.run.id,
      status: "completed",
      healthScore: 80,
      riskScore: 20,
      securityScore: 90,
      osvSummaryJson: { status: "completed", advisoryCount: 1 },
      metricsJson: {},
      partialReasons: [],
      symbols: [],
      findingsList: [
        {
          id: "SEC-001",
          source: "secret_scan",
          evidenceLevel: "STATIC",
          severity: "HIGH",
          ruleId: "SEC_RULE",
          title: "Token",
          filePath: "src/a.ts",
          startLine: 1,
          endLine: 1,
          maskedSnippet: "ghp_****",
        },
      ],
      nowMs: 1_001_000,
    });

    const r2 = await store.acquireOrReuseAnalysisRun({
      repositoryId: pubRepo.id,
      commitSha: "2222222",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      triggeredByUserId: alice.user.id,
      bypassCache: true,
      nowMs: 2_000_000,
    });
    await store.finalizeAnalysisRun({
      runId: r2.run.id,
      status: "partial",
      healthScore: 85,
      riskScore: 15,
      securityScore: 95,
      osvSummaryJson: { status: "completed", advisoryCount: 0 },
      metricsJson: {},
      partialReasons: ["max_source_files_reached"],
      symbols: [],
      findingsList: [],
      nowMs: 2_001_000,
    });

    // Bob's independent snapshot on the same repo
    const bobRun = await store.acquireOrReuseAnalysisRun({
      repositoryId: pubRepo.id,
      commitSha: "3333333",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      triggeredByUserId: bob.user.id,
      bypassCache: true,
      nowMs: 3_000_000,
    });
    await store.finalizeAnalysisRun({
      runId: bobRun.run.id,
      status: "completed",
      healthScore: 70,
      riskScore: 30,
      securityScore: 80,
      metricsJson: {},
      partialReasons: [],
      symbols: [],
      findingsList: [],
      nowMs: 3_001_000,
    });

    // Note GET sees Alice's partial latest diff properly marked unreliable for resolved findings
    const alicePrivRepo = await store.upsertRepository({
      githubRepoId: 501,
      owner: "alice",
      name: "priv",
      isPrivate: true,
      defaultBranch: "main",
    });
    await store.syncUserInstallations(alice.user.id, [
      {
        installationId: 88,
        accountId: 11,
        accountType: "User",
        accountLogin: "alice",
        permissions: { contents: "read" },
        suspendedAt: null,
        repositories: [
          { githubRepoId: 501, owner: "alice", name: "priv", isPrivate: true, defaultBranch: "main" },
        ],
      },
    ]);
    const pr1 = await store.acquireOrReuseAnalysisRun({
      repositoryId: alicePrivRepo.id,
      commitSha: "aaaa111",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      isPrivate: true,
      triggeredByUserId: alice.user.id,
      nowMs: 1_500_000,
    });
    await store.finalizeAnalysisRun({
      runId: pr1.run.id,
      status: "completed",
      healthScore: 75,
      riskScore: 25,
      securityScore: 85,
      metricsJson: {},
      partialReasons: [],
      symbols: [],
      findingsList: [
        {
          id: "SEC-001",
          source: "secret_scan",
          evidenceLevel: "STATIC",
          severity: "HIGH",
          ruleId: "SEC_RULE",
          title: "Token",
          filePath: "src/a.ts",
          startLine: 1,
          endLine: 1,
          maskedSnippet: "ghp_****",
        },
      ],
      nowMs: 1_501_000,
    });
    const pr2 = await store.acquireOrReuseAnalysisRun({
      repositoryId: alicePrivRepo.id,
      commitSha: "bbbb222",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      isPrivate: true,
      triggeredByUserId: alice.user.id,
      bypassCache: true,
      nowMs: 2_500_000,
    });
    await store.finalizeAnalysisRun({
      runId: pr2.run.id,
      status: "partial",
      healthScore: 82,
      riskScore: 18,
      securityScore: 90,
      metricsJson: {},
      partialReasons: ["max_source_files_reached"],
      symbols: [],
      findingsList: [],
      nowMs: 2_501_000,
    });

    const historyHandler = createHistoryHandler({
      env: makeEnv(),
      store,
      ratelimit: new InMemorySlidingWindowLimiter(20, 60_000),
      appAdapter: {
        isConfigured: () => true,
        async getInstallUrl() {
          return "";
        },
        getOAuthLoginUrl() {
          return "";
        },
        async exchangeOAuthCode() {
          throw new Error("unused");
        },
        async listUserInstallations() {
          return [];
        },
        async mintInstallationToken() {
          return { token: "ghs_okToken", expiresAt: null };
        },
      },
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            id: 501,
            full_name: "alice/priv",
            private: true,
            default_branch: "main",
            html_url: "https://github.com/alice/priv",
          }),
          { status: 200 }
        ),
    });

    const getPriv = makeReqRes(
      "GET",
      "/api/history?owner=alice&repo=priv",
      undefined,
      { cookie: alice.cookieHeader }
    );
    await historyHandler(getPriv.req, getPriv.res);
    expect(getPriv.res.statusCode).toBe(200);
    const hData = JSON.parse(getPriv.res.bodyText).data;
    expect(hData.trends).toHaveLength(2);
    expect(hData.latestDiff.healthDelta).toBe(7);
    expect(hData.latestDiff.findingsComparisonReliable).toBe(false);
    expect(hData.latestDiff.resolvedFindings).toEqual([]);

    // Tenant-scoped delete by Alice deletes ONLY Alice's runs, leaving Bob's run intact!
    const delPub = makeReqRes(
      "DELETE",
      "/api/history?owner=acme&repo=shared-pub",
      undefined,
      { cookie: alice.cookieHeader, "x-csrf-token": alice.csrf }
    );
    await historyHandler(delPub.req, delPub.res);
    expect(delPub.res.statusCode).toBe(200);
    expect(JSON.parse(delPub.res.bodyText).data.deletedRunsCount).toBe(2);
    expect(store.runs.has(bobRun.run.id)).toBe(true);
  });

  it("enforces CRON_SECRET, installation authorization, OSV opt-out, and deadline budget on cron rescan", async () => {
    const store = new InMemoryPhase4Store();
    const cronHandler = createCronHandler({
      env: makeEnv(),
      store,
      redis: new InMemoryRedisStore(),
      maxRepos: 5,
      appAdapter: {
        isConfigured: () => true,
        async getInstallUrl() {
          return "";
        },
        getOAuthLoginUrl() {
          return "";
        },
        async exchangeOAuthCode() {
          throw new Error("unused");
        },
        async listUserInstallations() {
          return [];
        },
        async mintInstallationToken(id) {
          if (id === 999) {
            throw new InstallationAccessError("Revoked", 403, "installation_revoked");
          }
          return { token: "ghs_cronToken", expiresAt: null };
        },
      },
      evidenceDeps: {
        analyzeRepoFn: async (owner, repo) => ({
          owner,
          repo,
          repoName: `${owner}/${repo}`,
          repoUrl: `https://github.com/${owner}/${repo}`,
          defaultBranch: "main",
          lastCommitSha: "dddddddddddddddddddddddddddddddddddddddd",
          isPrivate: true,
          openIssues: 0,
          fetchedAtMs: 1_700_000_000_000,
          availability: { openIssues: "available", fileTree: "complete" },
          dependencyInventory: { status: "available", scannableDependencies: [] },
          fileTree: [],
          stars: 1,
          forks: 0,
          watchers: 1,
        }),
        scanOsvFn: async () => {
          throw new Error("OSV must not be called when opted out");
        },
        fetchScorecardFn: async () => {
          throw new Error("Scorecard must not be called on private repo");
        },
        fetchMaintenanceFn: async () => ({ detailsStatus: "idle", endpoints: {} }),
      },
    });

    // 1. Unauthorized cron rejected 401
    const unauth = makeReqRes("GET", "/api/cron");
    await cronHandler(unauth.req, unauth.res);
    expect(unauth.res.statusCode).toBe(401);

    // 2. Seed two daily subscriptions: one revoked (999), one authorized with OSV opt-out (888)
    const user = await store.upsertUser({ githubUserId: 77, login: "cron-owner" });
    await store.updateUserPrivacyPreferences(user.id, { osvLookupConsent: false });

    const insts = await store.syncUserInstallations(user.id, [
      {
        installationId: 999,
        accountId: 77,
        accountType: "User",
        accountLogin: "cron-owner",
        permissions: { contents: "read" },
        suspendedAt: null,
        repositories: [
          { githubRepoId: 7001, owner: "cron-owner", name: "revoked-repo", isPrivate: true, defaultBranch: "main" },
        ],
      },
      {
        installationId: 888,
        accountId: 77,
        accountType: "User",
        accountLogin: "cron-owner",
        permissions: { contents: "read" },
        suspendedAt: null,
        repositories: [
          { githubRepoId: 7002, owner: "cron-owner", name: "active-repo", isPrivate: true, defaultBranch: "main" },
        ],
      },
    ]);

    await store.upsertRepoSubscription({
      userId: user.id,
      repositoryId: insts[0].repositories[0].id,
      installationId: insts[0].installation.id,
      deterministicOnly: true,
      allowOsvLookup: false,
      cadence: "daily",
    });
    await store.upsertRepoSubscription({
      userId: user.id,
      repositoryId: insts[1].repositories[0].id,
      installationId: insts[1].installation.id,
      deterministicOnly: true,
      allowOsvLookup: false,
      cadence: "daily",
    });

    const okCron = makeReqRes("GET", "/api/cron", undefined, {
      authorization: `Bearer ${TEST_CRON_SECRET}`,
    });
    await cronHandler(okCron.req, okCron.res);
    expect(okCron.res.statusCode).toBe(200);
    const data = JSON.parse(okCron.res.bodyText).data;
    expect(data.processed).toBe(2);
    expect(data.skippedUnauthorized).toBe(1);
    expect(data.succeeded).toBe(1);
  });

  it("enforces per-repo 50-run retention, 90d/30d expiry pruning, and Redis NX cron locking across concurrent, expired, and failed runs", async () => {
    const store = new InMemoryPhase4Store();
    const alice = await store.upsertUser({ githubUserId: 10, login: "alice" });
    const bob = await store.upsertUser({ githubUserId: 20, login: "bob" });
    const repo = await store.upsertRepository({
      githubRepoId: 8801,
      owner: "acme",
      name: "monorepo",
      isPrivate: true,
      defaultBranch: "main",
    });

    // 1. Tenant-safe per-repo cap (50 runs): seed 52 finalized runs for Alice + 1 for Bob
    const baseMs = 1_700_000_000_000;
    const aliceIds = [];
    for (let i = 0; i < RETENTION_POLICY.maxSnapshotsPerRepo + 2; i += 1) {
      const acq = await store.acquireOrReuseAnalysisRun({
        repositoryId: repo.id,
        commitSha: `sha-${String(i).padStart(4, "0")}`,
        scoringVersion: "v2.0",
        analyzerVersion: "p3.1.0",
        isPrivate: true,
        triggeredByUserId: alice.id,
        bypassCache: true,
        nowMs: baseMs + i * 1000,
      });
      await store.finalizeAnalysisRun({
        runId: acq.run.id,
        status: "completed",
        metricsJson: {},
        partialReasons: [],
        symbols: [],
        findingsList: [],
        nowMs: baseMs + i * 1000,
      });
      aliceIds.push(acq.run.id);
    }

    const bobAcq = await store.acquireOrReuseAnalysisRun({
      repositoryId: repo.id,
      commitSha: "bob-sha",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      isPrivate: true,
      triggeredByUserId: bob.id,
      nowMs: baseMs + 100_000,
    });
    await store.finalizeAnalysisRun({
      runId: bobAcq.run.id,
      status: "completed",
      metricsJson: {},
      partialReasons: [],
      symbols: [],
      findingsList: [],
      nowMs: baseMs + 100_000,
    });

    const aliceRemaining = await store.getRepoHistorySnapshots({
      owner: "acme",
      name: "monorepo",
      userId: alice.id,
      limit: 100,
    });
    expect(aliceRemaining).toHaveLength(RETENTION_POLICY.maxSnapshotsPerRepo);
    expect(store.runs.has(aliceIds[0])).toBe(false);
    expect(store.runs.has(aliceIds[1])).toBe(false);
    expect(store.runs.has(bobAcq.run.id)).toBe(true);

    // 2. Time-based expiry (90d analysis runs, 30d chat sessions)
    const oldSession = await store.createChatSession({
      analysisRunId: bobAcq.run.id,
      userId: bob.id,
      anonTokenHash: "h1",
      model: "gemini-2.5-flash",
      promptVersion: "v1",
    });
    store.sessions.get(oldSession.id).updatedAt = new Date(
      baseMs - (RETENTION_POLICY.chatRetentionDays + 2) * 86_400_000
    );
    store.runs.get(aliceIds[2]).createdAt = new Date(
      baseMs - (RETENTION_POLICY.historyRetentionDays + 2) * 86_400_000
    );
    const pruned = await store.pruneExpiredRetentionData(baseMs);
    expect(pruned.deletedChatSessionsCount).toBe(1);
    expect(pruned.deletedRunsCount).toBe(1);
    expect(store.sessions.has(oldSession.id)).toBe(false);

    // 3. Redis NX cron lock: concurrent hold returns skippedByLock=true; expiry & failure paths recover cleanly
    let fakeNowMs = 1_700_500_000_000;
    const redis = new InMemoryRedisStore(() => fakeNowMs);
    await redis.set(CRON_LOCK_KEY, "other-worker-token", { nx: true, ex: 10 });

    const skippedRes = await runScheduledRescanTick({
      env: makeEnv(),
      store,
      redis,
      appAdapter: {
        isConfigured: () => true,
        async getInstallUrl() { return ""; },
        getOAuthLoginUrl() { return ""; },
        async exchangeOAuthCode() { throw new Error("unused"); },
        async listUserInstallations() { return []; },
        async mintInstallationToken() { return { token: "t", expiresAt: null }; },
      },
      nowMs: fakeNowMs,
    });
    expect(skippedRes.skippedByLock).toBe(true);
    expect(skippedRes.processed).toBe(0);

    // Advance past 10s TTL -> lock expired cleanly and tick proceeds & releases lock afterward
    fakeNowMs += 11_000;
    const okRes = await runScheduledRescanTick({
      env: makeEnv(),
      store,
      redis,
      appAdapter: {
        isConfigured: () => true,
        async getInstallUrl() { return ""; },
        getOAuthLoginUrl() { return ""; },
        async exchangeOAuthCode() { throw new Error("unused"); },
        async listUserInstallations() { return []; },
        async mintInstallationToken() { return { token: "t", expiresAt: null }; },
      },
      nowMs: fakeNowMs,
    });
    expect(okRes.skippedByLock).toBe(false);
    expect(await redis.get(CRON_LOCK_KEY)).toBeNull();

    // Even if store fails mid-tick, lock is released cleanly in finally
    const brokenStore = {
      ...store,
      async pruneExpiredRetentionData() {
        throw new Error("Simulated transient DB failure");
      },
    };
    await expect(
      runScheduledRescanTick({
        env: makeEnv(),
        store: brokenStore,
        redis,
        appAdapter: {
          isConfigured: () => true,
          async getInstallUrl() { return ""; },
          getOAuthLoginUrl() { return ""; },
          async exchangeOAuthCode() { throw new Error("unused"); },
          async listUserInstallations() { return []; },
          async mintInstallationToken() { return { token: "t", expiresAt: null }; },
        },
        nowMs: fakeNowMs,
      })
    ).rejects.toThrow("Simulated transient DB failure");
    expect(await redis.get(CRON_LOCK_KEY)).toBeNull();
  });

  it("fails closed without Redis or when Redis throws, prevents unauthorized subscription starvation, and resumes on reinstall", async () => {
    const store = new InMemoryPhase4Store();
    const scannedRepos = [];
    const baseAppAdapter = {
      isConfigured: () => true,
      async getInstallUrl() { return ""; },
      getOAuthLoginUrl() { return ""; },
      async exchangeOAuthCode() { throw new Error("unused"); },
      async listUserInstallations() { return []; },
      async mintInstallationToken(id) {
        if (id >= 900 && id < 910) {
          throw new InstallationAccessError("Revoked", 403, "installation_revoked");
        }
        return { token: `ghs_token_${id}`, expiresAt: null };
      },
    };
    const evidenceDeps = {
      analyzeRepoFn: async (owner, repo) => {
        scannedRepos.push(`${owner}/${repo}`);
        return {
          owner,
          repo,
          repoName: `${owner}/${repo}`,
          repoUrl: `https://github.com/${owner}/${repo}`,
          defaultBranch: "main",
          lastCommitSha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
          isPrivate: true,
          openIssues: 0,
          fetchedAtMs: 1_700_000_000_000,
          availability: { openIssues: "available", fileTree: "complete" },
          dependencyInventory: { status: "available", scannableDependencies: [] },
          fileTree: [],
          stars: 1,
          forks: 0,
          watchers: 1,
        };
      },
      scanOsvFn: async () => ({ vulnerabilityScan: { status: "not_scanned", advisoryCount: 0 }, vulnerabilities: [] }),
      fetchScorecardFn: async () => ({ status: "not_scored" }),
      fetchMaintenanceFn: async () => ({ detailsStatus: "idle", endpoints: {} }),
    };

    // 1. Missing Redis config fails closed 503 protection_unconfigured
    const noRedisHandler = createCronHandler({
      env: makeEnv(),
      store,
      appAdapter: baseAppAdapter,
      evidenceDeps,
    });
    const noRedisRes = makeReqRes("GET", "/api/cron", undefined, {
      authorization: `Bearer ${TEST_CRON_SECRET}`,
    });
    await noRedisHandler(noRedisRes.req, noRedisRes.res);
    expect(noRedisRes.res.statusCode).toBe(503);
    expect(JSON.parse(noRedisRes.res.bodyText).error.code).toBe("protection_unconfigured");

    // 2. Runtime Redis lock failure fails closed 503 protection_unavailable
    const brokenRedis = new InMemoryRedisStore();
    brokenRedis.set = async () => {
      throw new Error("ECONNREFUSED redis");
    };
    const brokenRedisHandler = createCronHandler({
      env: makeEnv(),
      store,
      redis: brokenRedis,
      appAdapter: baseAppAdapter,
      evidenceDeps,
    });
    const brokenRedisRes = makeReqRes("GET", "/api/cron", undefined, {
      authorization: `Bearer ${TEST_CRON_SECRET}`,
    });
    await brokenRedisHandler(brokenRedisRes.req, brokenRedisRes.res);
    expect(brokenRedisRes.res.statusCode).toBe(503);
    expect(JSON.parse(brokenRedisRes.res.bodyText).error.code).toBe("protection_unavailable");
    expect(scannedRepos).toHaveLength(0);

    // 3. Seed 5 unauthorized subscriptions followed by 2 valid ones (maxRepos=3 per tick)
    const user = await store.upsertUser({ githubUserId: 404, login: "org-user" });
    await store.updateUserPrivacyPreferences(user.id, { osvLookupConsent: false });

    const syncedBad = await store.syncUserInstallations(user.id, [
      {
        installationId: 901,
        accountId: 404,
        accountType: "User",
        accountLogin: "org-user",
        permissions: { contents: "read" },
        suspendedAt: null,
        repositories: [1, 2, 3, 4, 5].map((n) => ({
          githubRepoId: 9100 + n,
          owner: "org-user",
          name: `bad-${n}`,
          isPrivate: true,
          defaultBranch: "main",
        })),
      },
      {
        installationId: 801,
        accountId: 404,
        accountType: "User",
        accountLogin: "org-user",
        permissions: { contents: "read" },
        suspendedAt: null,
        repositories: [1, 2].map((n) => ({
          githubRepoId: 8100 + n,
          owner: "org-user",
          name: `good-${n}`,
          isPrivate: true,
          defaultBranch: "main",
        })),
      },
    ]);

    for (const r of syncedBad[0].repositories) {
      await store.upsertRepoSubscription({
        userId: user.id,
        repositoryId: r.id,
        installationId: syncedBad[0].installation.id,
        deterministicOnly: true,
        allowOsvLookup: false,
        cadence: "daily",
      });
    }
    for (const r of syncedBad[1].repositories) {
      await store.upsertRepoSubscription({
        userId: user.id,
        repositoryId: r.id,
        installationId: syncedBad[1].installation.id,
        deterministicOnly: true,
        allowOsvLookup: false,
        cadence: "daily",
      });
    }

    let nowMs = 1_700_600_000_000;
    const redis = new InMemoryRedisStore(() => nowMs);
    const handler = createCronHandler({
      env: makeEnv(),
      store,
      redis,
      appAdapter: baseAppAdapter,
      evidenceDeps,
      maxRepos: 3,
      nowFn: () => nowMs,
    });

    // Tick 1: first 3 bad subscriptions enter cooldown backoff without crashing
    const t1 = makeReqRes("GET", "/api/cron", undefined, { authorization: `Bearer ${TEST_CRON_SECRET}` });
    await handler(t1.req, t1.res);
    expect(t1.res.statusCode).toBe(200);
    expect(JSON.parse(t1.res.bodyText).data.skippedUnauthorized).toBe(3);

    // Tick 2 (1 min later): bad 4, bad 5, and good-1 are picked up -> good-1 scans!
    nowMs += 60_000;
    const t2 = makeReqRes("GET", "/api/cron", undefined, { authorization: `Bearer ${TEST_CRON_SECRET}` });
    await handler(t2.req, t2.res);
    expect(t2.res.statusCode).toBe(200);
    expect(JSON.parse(t2.res.bodyText).data.succeeded).toBe(1);
    expect(scannedRepos).toContain("org-user/good-1");

    // Tick 3 (1 min later): good-2 is picked up -> good-2 scans!
    nowMs += 60_000;
    const t3 = makeReqRes("GET", "/api/cron", undefined, { authorization: `Bearer ${TEST_CRON_SECRET}` });
    await handler(t3.req, t3.res);
    expect(t3.res.statusCode).toBe(200);
    expect(JSON.parse(t3.res.bodyText).data.succeeded).toBe(1);
    expect(scannedRepos).toContain("org-user/good-2");

    // Restore / reinstall formerly revoked installation 901 as new valid installation 951 -> cooldown resets & resumes!
    nowMs += 60_000;
    await store.syncUserInstallations(user.id, [
      {
        installationId: 951,
        accountId: 404,
        accountType: "User",
        accountLogin: "org-user",
        permissions: { contents: "read" },
        suspendedAt: null,
        repositories: [
          {
            githubRepoId: 9101,
            owner: "org-user",
            name: "bad-1",
            isPrivate: true,
            defaultBranch: "main",
          },
        ],
      },
    ]);
    const t4 = makeReqRes("GET", "/api/cron", undefined, { authorization: `Bearer ${TEST_CRON_SECRET}` });
    await handler(t4.req, t4.res);
    expect(t4.res.statusCode).toBe(200);
    expect(JSON.parse(t4.res.bodyText).data.succeeded).toBe(1);
    expect(scannedRepos).toContain("org-user/bad-1");
  });

  it("Block 1: enforces fail-closed rate limiting on /api/history (503 unconfigured/error, 429 exceeded)", async () => {
    const store = new InMemoryPhase4Store();
    const baseAdapter = {
      isConfigured: () => true,
      async getInstallUrl() {
        return "";
      },
      getOAuthLoginUrl() {
        return "";
      },
      async exchangeOAuthCode() {
        throw new Error("unused");
      },
      async listUserInstallations() {
        return [];
      },
      async mintInstallationToken() {
        return { token: "ghs_unused", expiresAt: null };
      },
    };

    const unconfiguredHistory = createHistoryHandler({
      env: makeEnv(),
      store,
      appAdapter: baseAdapter,
      ratelimit: null,
    });
    for (const [m, url, body] of [
      ["GET", "/api/history?owner=acme&repo=demo", undefined],
      ["POST", "/api/history?action=analyze", { repoUrl: "https://github.com/acme/demo" }],
      ["DELETE", "/api/history?owner=acme&repo=demo", undefined],
    ]) {
      const rr = makeReqRes(m, url, body);
      await unconfiguredHistory(rr.req, rr.res);
      expect(rr.res.statusCode).toBe(503);
      expect(JSON.parse(rr.res.bodyText).error.code).toBe("protection_unconfigured");
    }

    const throwingHistory = createHistoryHandler({
      env: makeEnv(),
      store,
      appAdapter: baseAdapter,
      ratelimit: {
        limit: async () => {
          throw new Error("ECONNREFUSED https://secret-redis.upstash.io token=xyz");
        },
      },
    });
    const thr = makeReqRes("POST", "/api/history?action=analyze", {
      repoUrl: "https://github.com/acme/demo",
    });
    await throwingHistory(thr.req, thr.res);
    expect(thr.res.statusCode).toBe(503);
    expect(JSON.parse(thr.res.bodyText).error.code).toBe("protection_unavailable");
    expect(thr.res.bodyText).not.toContain("secret-redis");

    const limitedHistory = createHistoryHandler({
      env: makeEnv(),
      store,
      appAdapter: baseAdapter,
      ratelimit: { limit: async () => ({ success: false }) },
    });
    const lim = makeReqRes("GET", "/api/history?owner=acme&repo=demo");
    await limitedHistory(lim.req, lim.res);
    expect(lim.res.statusCode).toBe(429);
    expect(JSON.parse(lim.res.bodyText).error.code).toBe("rate_limit_exceeded");
  });

  it("Block 2: prunes aged terminal webhook_deliveries, analysis_jobs, and llm_usage in bounded batches while preserving active/replay records", async () => {
    const store = new InMemoryPhase4Store();
    const nowMs = Date.parse("2026-12-28T12:00:00Z");
    const dayMs = 86_400_000;
    const repo = await store.upsertRepository({ owner: "acme", name: "retain", defaultBranch: "main" });

    // 1. Seed webhook deliveries (terminal >30d vs terminal <=30d vs accepted >30d vs processed >30d linked to queued/running job)
    const oldProcessedMs = nowMs - (RETENTION_POLICY.webhookDeliveryRetentionDays + 5) * dayMs;
    const recentProcessedMs = nowMs - 5 * dayMs;

    await store.recordWebhookDeliveryIfNew({
      deliveryId: "del-old-processed-deletable",
      installationId: 1,
      eventType: "pull_request",
      status: "processed",
      nowMs: oldProcessedMs,
    });
    await store.recordWebhookDeliveryIfNew({
      deliveryId: "del-old-failed-deletable",
      installationId: 1,
      eventType: "pull_request",
      status: "failed",
      nowMs: oldProcessedMs,
    });
    await store.recordWebhookDeliveryIfNew({
      deliveryId: "del-old-ignored-deletable",
      installationId: 1,
      eventType: "pull_request",
      status: "ignored",
      nowMs: oldProcessedMs,
    });
    await store.recordWebhookDeliveryIfNew({
      deliveryId: "del-recent-replay-keep",
      installationId: 1,
      eventType: "pull_request",
      status: "processed",
      nowMs: recentProcessedMs,
    });
    await store.recordWebhookDeliveryIfNew({
      deliveryId: "del-old-accepted-keep",
      installationId: 1,
      eventType: "pull_request",
      status: "accepted",
      nowMs: oldProcessedMs,
    });
    await store.recordWebhookDeliveryIfNew({
      deliveryId: "del-old-linked-active-keep",
      installationId: 1,
      eventType: "pull_request",
      status: "processed",
      nowMs: oldProcessedMs,
    });

    // 2. Seed analysis jobs (old terminal vs old queued/running vs recent completedAt)
    const oldJobCreatedMs = nowMs - (RETENTION_POLICY.analysisJobRetentionDays + 5) * dayMs;
    const oldJobCompleted = await store.enqueueAnalysisJob({
      deliveryId: "del-old-processed-deletable",
      repositoryId: repo.id,
      installationId: 1,
      jobType: "pr_review",
      commitSha: "1111111111111111111111111111111111111111",
      baseSha: "0000000000000000000000000000000000000000",
      prNumber: 10,
      nowMs: oldJobCreatedMs,
    });
    store.jobsMap.get(oldJobCompleted.job.id).status = "completed";
    store.jobsMap.get(oldJobCompleted.job.id).completedAt = new Date(oldJobCreatedMs + 60_000);

    const oldJobSuperseded = await store.enqueueAnalysisJob({
      deliveryId: null,
      repositoryId: repo.id,
      installationId: 1,
      jobType: "pr_review",
      commitSha: "2222222222222222222222222222222222222222",
      baseSha: "0000000000000000000000000000000000000000",
      prNumber: 11,
      nowMs: oldJobCreatedMs,
    });
    store.jobsMap.get(oldJobSuperseded.job.id).status = "superseded";
    store.jobsMap.get(oldJobSuperseded.job.id).completedAt = new Date(oldJobCreatedMs + 60_000);

    const recentFinishedOldQueuedJob = await store.enqueueAnalysisJob({
      deliveryId: null,
      repositoryId: repo.id,
      installationId: 1,
      jobType: "pr_review",
      commitSha: "3333333333333333333333333333333333333333",
      baseSha: "0000000000000000000000000000000000000000",
      prNumber: 12,
      nowMs: oldJobCreatedMs,
    });
    store.jobsMap.get(recentFinishedOldQueuedJob.job.id).status = "completed";
    store.jobsMap.get(recentFinishedOldQueuedJob.job.id).completedAt = new Date(nowMs - 2 * dayMs);

    const oldQueuedKeep = await store.enqueueAnalysisJob({
      deliveryId: "del-old-linked-active-keep",
      repositoryId: repo.id,
      installationId: 1,
      jobType: "pr_review",
      commitSha: "4444444444444444444444444444444444444444",
      baseSha: "0000000000000000000000000000000000000000",
      prNumber: 13,
      nowMs: oldJobCreatedMs,
    });
    const oldRunningKeep = await store.enqueueAnalysisJob({
      deliveryId: null,
      repositoryId: repo.id,
      installationId: 1,
      jobType: "pr_review",
      commitSha: "5555555555555555555555555555555555555555",
      baseSha: "0000000000000000000000000000000000000000",
      prNumber: 14,
      nowMs: oldJobCreatedMs,
    });
    store.jobsMap.get(oldRunningKeep.job.id).status = "running";

    // 3. Seed llm_usage (>90d vs <=90d)
    for (const invId of ["inv-old-1", "inv-old-2", "inv-old-3"]) {
      await store.upsertLlmUsage({
        invocationId: invId,
        feature: "ask_chat",
        model: "gemini-2.5-flash",
        promptVersion: "v1",
        inputTokens: 100,
        outputTokens: 50,
        costMicrodollars: 500,
        latencyMs: 25,
      });
      store.usageRows.get(invId).createdAt = new Date(
        nowMs - (RETENTION_POLICY.llmUsageRetentionDays + 5) * dayMs
      );
    }
    await store.upsertLlmUsage({
      invocationId: "inv-fresh-keep",
      feature: "ask_chat",
      model: "gemini-2.5-flash",
      promptVersion: "v1",
      inputTokens: 100,
      outputTokens: 50,
      costMicrodollars: 500,
      latencyMs: 25,
    });
    store.usageRows.get("inv-fresh-keep").createdAt = new Date(nowMs - 10 * dayMs);

    // Bounded batchLimit=2 must cap per-table deletions cleanly on pass 1
    const pass1 = await store.pruneExpiredRetentionData(nowMs, 2);
    expect(pass1.deletedAnalysisJobsCount).toBe(2);
    expect(pass1.deletedWebhookDeliveriesCount).toBe(2);
    expect(pass1.deletedLlmUsageCount).toBe(2);

    // Pass 2 drains the remaining single expired delivery + usage row
    const pass2 = await store.pruneExpiredRetentionData(nowMs, 2);
    expect(pass2.deletedAnalysisJobsCount).toBe(0);
    expect(pass2.deletedWebhookDeliveriesCount).toBe(1);
    expect(pass2.deletedLlmUsageCount).toBe(1);

    // Verify all preserved records survived
    expect(store.deliveriesMap.has("del-recent-replay-keep")).toBe(true);
    expect(store.deliveriesMap.has("del-old-accepted-keep")).toBe(true);
    expect(store.deliveriesMap.has("del-old-linked-active-keep")).toBe(true);
    expect(store.deliveriesMap.has("del-old-processed-deletable")).toBe(false);

    expect(store.jobsMap.has(oldQueuedKeep.job.id)).toBe(true);
    expect(store.jobsMap.has(oldRunningKeep.job.id)).toBe(true);
    expect(store.jobsMap.has(recentFinishedOldQueuedJob.job.id)).toBe(true);
    expect(store.jobsMap.has(oldJobCompleted.job.id)).toBe(false);
    expect(store.jobsMap.has(oldJobSuperseded.job.id)).toBe(false);

    expect(store.usageRows.has("inv-fresh-keep")).toBe(true);
    expect(store.usageRows.size).toBe(1);
  });

  it("Block 2 retention batchLimit: defaults to 200, clamps 500/201/invalid/zero/negative safely, and honors smaller limits", async () => {
    expect(RETENTION_POLICY.defaultBatchLimit).toBe(200);
    expect(RETENTION_POLICY.maxBatchLimit).toBe(200);
    expect(normalizeRetentionBatchLimit()).toBe(200);
    expect(normalizeRetentionBatchLimit(500)).toBe(200);
    expect(normalizeRetentionBatchLimit(201)).toBe(200);
    expect(normalizeRetentionBatchLimit(50)).toBe(50);
    expect(normalizeRetentionBatchLimit(0)).toBe(1);
    expect(normalizeRetentionBatchLimit(-25)).toBe(1);
    expect(normalizeRetentionBatchLimit(Number.NaN)).toBe(200);
    expect(normalizeRetentionBatchLimit(Number.POSITIVE_INFINITY)).toBe(200);

    const store = new InMemoryPhase4Store();
    const nowMs = Date.parse("2026-12-28T12:00:00Z");
    const dayMs = 86_400_000;
    const oldUsageDate = new Date(
      nowMs - (RETENTION_POLICY.llmUsageRetentionDays + 5) * dayMs
    );
    const oldWebhookMs = nowMs - (RETENTION_POLICY.webhookDeliveryRetentionDays + 5) * dayMs;
    const repo = await store.upsertRepository({ owner: "acme", name: "cap", defaultBranch: "main" });

    // Seed 230 expired records across llm_usage, webhook_deliveries, and completed analysis_jobs
    for (let i = 0; i < 230; i += 1) {
      const invId = `cap-inv-${i}`;
      await store.upsertLlmUsage({
        invocationId: invId,
        feature: "ask_chat",
        model: "gemini-2.5-flash",
        promptVersion: "v1",
        inputTokens: 10,
        outputTokens: 5,
        costMicrodollars: 100,
        latencyMs: 10,
      });
      store.usageRows.get(invId).createdAt = oldUsageDate;

      await store.recordWebhookDeliveryIfNew({
        deliveryId: `cap-del-${i}`,
        installationId: 1,
        eventType: "pull_request",
        status: "processed",
        nowMs: oldWebhookMs,
      });

      const enq = await store.enqueueAnalysisJob({
        deliveryId: null,
        repositoryId: repo.id,
        installationId: 1,
        jobType: "pr_review",
        commitSha: `${i.toString(16).padStart(40, "a")}`,
        baseSha: "0".repeat(40),
        prNumber: 1000 + i,
        nowMs: oldWebhookMs,
      });
      store.jobsMap.get(enq.job.id).status = "completed";
      store.jobsMap.get(enq.job.id).completedAt = new Date(oldWebhookMs + 1000);
    }

    // Valid smaller limit (5) deletes exactly 5 per table
    const smallPass = await store.pruneExpiredRetentionData(nowMs, 5);
    expect(smallPass.deletedLlmUsageCount).toBe(5);
    expect(smallPass.deletedWebhookDeliveriesCount).toBe(5);
    expect(smallPass.deletedAnalysisJobsCount).toBe(5);

    // Zero or negative limit is clamped to 1, never bypassing bounds or wiping unlimited rows
    const zeroPass = await store.pruneExpiredRetentionData(nowMs, 0);
    expect(zeroPass.deletedLlmUsageCount).toBe(1);
    const negPass = await store.pruneExpiredRetentionData(nowMs, -10);
    expect(negPass.deletedLlmUsageCount).toBe(1);

    // Add 197 more to ensure > 200 remain so oversized 500 & 201 clamp at 200 cleanly
    for (let i = 230; i < 420; i += 1) {
      const invId = `cap-inv-${i}`;
      await store.upsertLlmUsage({
        invocationId: invId,
        feature: "ask_chat",
        model: "gemini-2.5-flash",
        promptVersion: "v1",
        inputTokens: 10,
        outputTokens: 5,
        costMicrodollars: 100,
        latencyMs: 10,
      });
      store.usageRows.get(invId).createdAt = oldUsageDate;
    }

    // Requested batchLimit=500 must clamp to 200
    const clamp500 = await store.pruneExpiredRetentionData(nowMs, 500);
    expect(clamp500.deletedLlmUsageCount).toBe(200);
    expect(clamp500.deletedWebhookDeliveriesCount).toBe(200);
    expect(clamp500.deletedAnalysisJobsCount).toBe(200);

    // Seed another 210 to verify 201 -> 200 and default -> 200
    for (let i = 420; i < 630; i += 1) {
      const invId = `cap-inv-${i}`;
      await store.upsertLlmUsage({
        invocationId: invId,
        feature: "ask_chat",
        model: "gemini-2.5-flash",
        promptVersion: "v1",
        inputTokens: 10,
        outputTokens: 5,
        costMicrodollars: 100,
        latencyMs: 10,
      });
      store.usageRows.get(invId).createdAt = oldUsageDate;
    }

    // Remaining in llm_usage: (420 - 5 - 1 - 1 - 200) + 210 = 423 -> batch 201 clamps to 200 -> 223 left
    const clamp201 = await store.pruneExpiredRetentionData(nowMs, 201);
    expect(clamp201.deletedLlmUsageCount).toBe(200);

    // Default batchLimit deletes exactly 200, leaving 23
    const defaultPass = await store.pruneExpiredRetentionData(nowMs);
    expect(defaultPass.deletedLlmUsageCount).toBe(200);
    expect(store.usageRows.size).toBe(23);
  });
});
