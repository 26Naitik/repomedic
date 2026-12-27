import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createExplainHandler } from "../api/explain.ts";
import { createHistoryHandler } from "../api/history.ts";
import { createAskHandler } from "../api/ask.ts";
import { AiConsentForbiddenError, authorizeRepoAccess } from "../src/lib/auth/authorizeRepoAccess.ts";
import { runAskRepoMedic } from "../src/lib/ask/askService.ts";
import { runFindingTriage } from "../src/lib/triage/triageService.ts";
import {
  CSRF_COOKIE_NAME,
  encryptSealedJson,
  hashOpaqueToken,
  SESSION_COOKIE_NAME,
} from "../src/lib/auth/session.ts";
import { InMemoryPhase4Store } from "../src/lib/db/repositories.ts";
import { InstallationAccessError } from "../src/lib/githubApp/appAuth.ts";
import { buildExplainCacheKey } from "../src/lib/explain/promptAndValidator.ts";
import {
  InMemoryRedisStore,
  InMemorySlidingWindowLimiter,
} from "../src/lib/protection/redisProtection.ts";

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

function makeEnv() {
  return {
    SESSION_SECRET: TEST_SECRET,
    LLM_PROVIDER: "google",
    LLM_MODEL_FAST: "gemini-2.5-flash",
    LLM_MODEL_REASON: "gemini-2.5-pro",
    LLM_API_KEY: "test-key",
    LLM_DAILY_BUDGET_USD: "2",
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

async function seedAuthenticatedUser(store, login, githubUserId, repoOwner, repoName, installationId) {
  const user = await store.upsertUser({ githubUserId, login });
  const sid = `sess-${login}-uuid`;
  await store.createUserSession({
    id: sid,
    userId: user.id,
    tokenHash: hashOpaqueToken(sid),
    expiresAt: new Date(Date.now() + 3600_000),
  });
  await store.syncUserInstallations(user.id, [
    {
      installationId,
      accountId: githubUserId,
      accountType: "User",
      accountLogin: login,
      permissions: { contents: "read", metadata: "read" },
      suspendedAt: null,
      repositories: [
        {
          githubRepoId: installationId + 500,
          owner: repoOwner,
          name: repoName,
          isPrivate: true,
          defaultBranch: "main",
        },
      ],
    },
  ]);

  const sealed = encryptSealedJson(
    { sid, uid: user.id, exp: Date.now() + 3600_000 },
    { SESSION_SECRET: TEST_SECRET }
  );
  const csrf = `csrf-${login}-1234567890abcdef`;
  const cookieHeader = `${SESSION_COOKIE_NAME}=${encodeURIComponent(sealed)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(csrf)}`;
  return { user, sid, csrf, cookieHeader };
}

describe("M5.3 Private Repository Access, Revocation, Consent, OSV Opt-Out & Cache Isolation", () => {
  it("enforces active installation check, rejects revoked/suspended installations even with stale cache, and keeps public repos anonymous", async () => {
    const store = new InMemoryPhase4Store();
    const alice = await seedAuthenticatedUser(store, "alice", 101, "alice", "vault", 801);
    const bob = await seedAuthenticatedUser(store, "bob", 202, "bob", "other", 802);

    let revokedInGitHub = false;
    const appAdapter = {
      isConfigured: () => true,
      async getInstallUrl() {
        return "https://github.com/apps/test/installations/new";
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
        if (revokedInGitHub) {
          throw new InstallationAccessError("Revoked", 403, "installation_revoked");
        }
        return { token: "ghs_ephemeralMintToken123456", expiresAt: null };
      },
    };

    const fetchPrivateMeta = async () =>
      new Response(
        JSON.stringify({
          id: 1301,
          full_name: "alice/vault",
          private: true,
          default_branch: "main",
          html_url: "https://github.com/alice/vault",
        }),
        { status: 200 }
      );

    // 1. Bob (wrong tenant) cannot access alice/vault -> 403
    await expect(
      authorizeRepoAccess({
        req: { headers: { cookie: bob.cookieHeader } },
        repoUrl: "https://github.com/alice/vault",
        store,
        appAdapter,
        env: makeEnv(),
        fetchFn: async () => new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }),
      })
    ).rejects.toMatchObject({ status: 403 });

    // 2. Alice authorized while active -> Scorecard skipped, shared Redis cache disabled!
    const okDecision = await authorizeRepoAccess({
      req: { headers: { cookie: alice.cookieHeader } },
      repoUrl: "https://github.com/alice/vault",
      requiresAi: false,
      store,
      appAdapter,
      env: makeEnv(),
      fetchFn: fetchPrivateMeta,
    });
    expect(okDecision.isPrivate).toBe(true);
    expect(okDecision.allowScorecard).toBe(false);
    expect(okDecision.allowSharedRedisCache).toBe(false);

    // 3. Installation revoked on GitHub -> rejected 403 and marked revoked in DB!
    revokedInGitHub = true;
    await expect(
      authorizeRepoAccess({
        req: { headers: { cookie: alice.cookieHeader } },
        repoUrl: "https://github.com/alice/vault",
        store,
        appAdapter,
        env: makeEnv(),
        fetchFn: fetchPrivateMeta,
      })
    ).rejects.toMatchObject({ status: 403, code: "installation_revoked" });

    // Subsequent attempt hits DB revoked state directly without minting
    await expect(
      authorizeRepoAccess({
        req: { headers: { cookie: alice.cookieHeader } },
        repoUrl: "https://github.com/alice/vault",
        store,
        appAdapter,
        env: makeEnv(),
        fetchFn: fetchPrivateMeta,
      })
    ).rejects.toMatchObject({ status: 403, code: "installation_revoked" });

    // 4. Public repository remains accessible anonymously without cookies
    const pubDecision = await authorizeRepoAccess({
      repoUrl: "https://github.com/acme/public-lib",
      store,
      appAdapter,
      env: makeEnv(),
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            id: 2001,
            full_name: "acme/public-lib",
            private: false,
            default_branch: "main",
            html_url: "https://github.com/acme/public-lib",
          }),
          { status: 200 }
        ),
    });
    expect(pubDecision.isPrivate).toBe(false);
    expect(pubDecision.allowSharedRedisCache).toBe(true);
    expect(pubDecision.allowScorecard).toBe(true);
  });

  it("enforces server-side AI consent, deterministic-only toggle, OSV opt-out, and zero shared Redis caching for private repos", async () => {
    const store = new InMemoryPhase4Store();
    const redis = new InMemoryRedisStore();
    const ratelimit = new InMemorySlidingWindowLimiter(30, 60_000);
    const alice = await seedAuthenticatedUser(store, "alice", 101, "alice", "secret-repo", 901);

    let osvCalled = 0;
    let scorecardCalled = 0;
    let llmCalled = 0;

    const appAdapter = {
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
        return { token: "ghs_mintedPrivateToken", expiresAt: null };
      },
    };

    const fetchPrivateMeta = async () =>
      new Response(
        JSON.stringify({
          id: 1401,
          full_name: "alice/secret-repo",
          private: true,
          default_branch: "main",
          html_url: "https://github.com/alice/secret-repo",
        }),
        { status: 200 }
      );

    const evidenceDeps = {
      analyzeRepoFn: async () => ({
        owner: "alice",
        repo: "secret-repo",
        repoName: "alice/secret-repo",
        repoUrl: "https://github.com/alice/secret-repo",
        defaultBranch: "main",
        lastCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        isPrivate: true,
        openIssues: 0,
        fetchedAtMs: 1_700_000_000_000,
        availability: { openIssues: "available", fileTree: "complete" },
        dependencyInventory: {
          status: "available",
          scannableDependencies: [{ ecosystem: "npm", name: "lodash", version: "4.17.20" }],
        },
        fileTree: [{ type: "blob", path: "package-lock.json", size: 120 }],
        stars: 1,
        forks: 0,
        watchers: 1,
      }),
      scanOsvFn: async () => {
        osvCalled += 1;
        return {
          vulnerabilityScan: { status: "completed", advisoryCount: 0, source: "osv.dev" },
          vulnerabilities: [],
        };
      },
      fetchScorecardFn: async () => {
        scorecardCalled += 1;
        return { status: "not_scored" };
      },
      fetchMaintenanceFn: async () => ({ detailsStatus: "idle", endpoints: {} }),
    };

    // 1. Without AI consent, Explain returns 403 ai_consent_required with 0 LLM spend
    const explainHandler = createExplainHandler({
      env: makeEnv(),
      redis,
      ratelimit,
      store,
      appAdapter,
      evidenceDeps,
      fetchFn: fetchPrivateMeta,
      createLlmAdapterFn: () => ({
        config: {
          provider: "google",
          modelId: "gemini-2.5-flash",
          mode: "fast",
          temperature: 0.2,
          maxOutputTokens: 1200,
          timeoutMs: 8000,
          modelConfigDigest: "d1",
          inputCostMicrodollarsPer1MTokens: 300_000,
          outputCostMicrodollarsPer1MTokens: 2_500_000,
        },
        promptCachingEnabled: false,
        async generateStructuredExplain() {
          llmCalled += 1;
          return {
            rawText: JSON.stringify({
              summary: "Private repository diagnostic overview.",
              topRisks: [
                {
                  title: "Meta check",
                  severity: "low",
                  category: "governance",
                  explanation: "Repo metadata verified.",
                  evidenceIds: ["repo_meta"],
                },
              ],
              remediationPlan: [
                {
                  priority: 1,
                  action: "Maintain lockfiles",
                  rationale: "Keep deps updated.",
                  effort: "low",
                  category: "governance",
                  evidenceIds: ["repo_meta"],
                },
              ],
              verificationChecklist: [{ check: "Verify lockfile", evidenceIds: ["repo_meta"] }],
            }),
            telemetry: {
              provider: "google",
              modelId: "gemini-2.5-flash",
              mode: "fast",
              inputTokens: 100,
              outputTokens: 50,
              totalTokens: 150,
              estimatedMicrodollars: 1000,
              latencyMs: 20,
            },
          };
        },
        async generateStructuredTriage() {
          throw new Error("unused");
        },
        async generateWithTools() {
          throw new Error("unused");
        },
      }),
    });

    const denyExplain = makeReqRes(
      "POST",
      "/api/explain",
      { repoUrl: "https://github.com/alice/secret-repo", mode: "fast" },
      { cookie: alice.cookieHeader, "x-csrf-token": alice.csrf }
    );
    await explainHandler(denyExplain.req, denyExplain.res);
    expect(denyExplain.res.statusCode).toBe(403);
    expect(JSON.parse(denyExplain.res.bodyText).error.code).toBe("ai_consent_required");
    expect(llmCalled).toBe(0);

    // Also verify Ask rejects 403 ai_consent_required without consent
    const askHandler = createAskHandler({
      env: makeEnv(),
      redis,
      ratelimit,
      store,
      appAdapter,
      fetchFn: fetchPrivateMeta,
    });
    const denyAsk = makeReqRes(
      "POST",
      "/api/ask",
      { repoUrl: "https://github.com/alice/secret-repo", question: "Where is auth?" },
      { cookie: alice.cookieHeader, "x-csrf-token": alice.csrf }
    );
    await askHandler(denyAsk.req, denyAsk.res);
    expect(denyAsk.res.statusCode).toBe(403);

    // 2. Deterministic-only private scan via POST /api/history works cleanly with OSV opted out
    await store.updateUserPrivacyPreferences(alice.user.id, {
      aiCodeConsent: false,
      osvLookupConsent: false,
      deterministicOnly: true,
    });
    const historyHandler = createHistoryHandler({
      env: makeEnv(),
      store,
      appAdapter,
      ratelimit,
      evidenceDeps,
      fetchFn: fetchPrivateMeta,
    });
    const detScan = makeReqRes(
      "POST",
      "/api/history?action=analyze",
      { repoUrl: "https://github.com/alice/secret-repo", saveHistory: true },
      { cookie: alice.cookieHeader, "x-csrf-token": alice.csrf }
    );
    await historyHandler(detScan.req, detScan.res);
    expect(detScan.res.statusCode).toBe(200);
    const detBody = JSON.parse(detScan.res.bodyText).data;
    expect(detBody.analysis.isPrivate).toBe(true);
    expect(detBody.analysis.vulnerabilityScan.status).toBe("disabled_by_privacy_policy");
    expect(osvCalled).toBe(0);
    expect(scorecardCalled).toBe(0);

    // 3. Grant AI consent, verify Explain succeeds AND writes ZERO keys to shared Redis cache!
    await store.updateUserPrivacyPreferences(alice.user.id, {
      aiCodeConsent: true,
      deterministicOnly: false,
    });
    const okExplain = makeReqRes(
      "POST",
      "/api/explain",
      { repoUrl: "https://github.com/alice/secret-repo", mode: "fast" },
      { cookie: alice.cookieHeader, "x-csrf-token": alice.csrf }
    );
    await explainHandler(okExplain.req, okExplain.res);
    expect(okExplain.res.statusCode).toBe(200);
    expect(llmCalled).toBe(1);

    const sharedKey = buildExplainCacheKey({
      provider: "google",
      modelId: "gemini-2.5-flash",
      modelConfigDigest: "d1",
      scoringVersion: "2.0",
      resolvedCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      repoKey: "alice/secret-repo",
      mode: "fast",
    });
    expect(await redis.get(sharedKey)).toBeNull();

    // 4. Tenant isolation in store: second user on same private commit gets independent run, never Alice's
    const bob = await store.upsertUser({ githubUserId: 222, login: "bob" });
    const repoRow = await store.upsertRepository({
      githubRepoId: 5001,
      owner: "alice",
      name: "secret-repo",
      isPrivate: true,
    });
    const aliceRun = await store.acquireOrReuseAnalysisRun({
      repositoryId: repoRow.id,
      commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      scoringVersion: "v2.0",
      analyzerVersion: "phase3-static-v1",
      isPrivate: true,
      triggeredByUserId: alice.user.id,
    });
    expect(aliceRun.action).toBe("acquired");
    await store.finalizeAnalysisRun({
      runId: aliceRun.run.id,
      status: "completed",
      metricsJson: {},
      partialReasons: [],
      symbols: [],
      findingsList: [],
    });

    expect(
      await store.getLatestUsableRun({
        repositoryId: repoRow.id,
        commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        scoringVersion: "v2.0",
        analyzerVersion: "phase3-static-v1",
        userId: bob.id,
      })
    ).toBeNull();

    const bobRun = await store.acquireOrReuseAnalysisRun({
      repositoryId: repoRow.id,
      commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      scoringVersion: "v2.0",
      analyzerVersion: "phase3-static-v1",
      isPrivate: true,
      triggeredByUserId: bob.id,
    });
    expect(bobRun.action).toBe("acquired");
    expect(bobRun.run.id).not.toBe(aliceRun.run.id);
  });

  it("rejects AI execution directly at Ask and Triage service boundaries when aiAllowed is false on public repos", async () => {
    const redis = new InMemoryRedisStore();
    const deniedDecision = {
      owner: "public-org",
      repo: "open-lib",
      repoKey: "public-org/open-lib",
      repoName: "public-org/open-lib",
      repoUrl: "https://github.com/public-org/open-lib",
      defaultBranch: "main",
      isPrivate: false,
      githubRepoId: 123,
      user: {
        id: "u-1",
        githubUserId: 1,
        login: "alice",
        aiCodeConsent: true,
        osvLookupConsent: true,
        deterministicOnly: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      installation: null,
      githubToken: null,
      aiAllowed: false,
      allowOsvLookup: true,
      allowScorecard: true,
      allowSharedRedisCache: true,
      requiresDbIsolation: false,
    };

    let llmInvocations = 0;
    const unexpectedLlmFactory = () => {
      llmInvocations += 1;
      throw new Error("LLM adapter must never be invoked when aiAllowed=false");
    };

    await expect(
      runAskRepoMedic(
        {
          repoUrl: "https://github.com/public-org/open-lib",
          question: "How does auth work?",
          mode: "fast",
        },
        {
          env: makeEnv(),
          redis,
          accessDecision: deniedDecision,
          createLlmAdapterFn: unexpectedLlmFactory,
        }
      )
    ).rejects.toBeInstanceOf(AiConsentForbiddenError);

    await expect(
      runFindingTriage(
        {
          repoUrl: "https://github.com/public-org/open-lib",
          evidenceId: "SEC-001",
          mode: "fast",
        },
        {
          env: makeEnv(),
          redis,
          accessDecision: deniedDecision,
          createLlmAdapterFn: unexpectedLlmFactory,
        }
      )
    ).rejects.toBeInstanceOf(AiConsentForbiddenError);

    expect(llmInvocations).toBe(0);
  });
});
