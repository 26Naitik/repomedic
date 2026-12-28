import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createAskHandler } from "../api/ask.ts";
import { verifyAskCitations } from "../src/lib/ask/citationValidator.ts";
import { InMemoryPhase4Store } from "../src/lib/db/repositories.ts";
import { PrivateRepoForbiddenError } from "../src/lib/evidence/builder.ts";
import { LlmProviderError } from "../src/lib/llm/adapter.ts";
import { hashClientIp } from "../src/lib/api/http.ts";
import {
  budgetKeysForDate,
  getUtcDateKey,
  InMemoryRedisStore,
  InMemorySlidingWindowLimiter,
  resolveActiveBudgetTargets,
} from "../src/lib/protection/redisProtection.ts";
import { evaluateAskFixtures } from "./evals/runAskEval.mjs";

function makeReqRes(method, body, headers = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = { origin: "http://localhost:5173", ...headers };
  req.body = body;
  const res = {
    statusCode: 200,
    writableEnded: false,
    headers: {},
    bodyText: "",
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

function makeBaseEnv() {
  return {
    LLM_PROVIDER: "google",
    LLM_MODEL_FAST: "gemini-2.5-flash",
    LLM_MODEL_REASON: "gemini-2.5-pro",
    LLM_API_KEY: "test-key",
    LLM_DAILY_BUDGET_USD: "2",
    LLM_ENABLE_PROMPT_CACHING: "false",
  };
}

describe("POST /api/ask Endpoint Integration", () => {
  it("enforces kill switch, Redis fail-closed, private repo 403, IDOR token check, and 12-turn cap", async () => {
    const store = new InMemoryPhase4Store();
    const redis = new InMemoryRedisStore();
    const ratelimit = new InMemorySlidingWindowLimiter(20, 60_000);

    // Kill switch
    const killHandler = createAskHandler({
      env: { ...makeBaseEnv(), LLM_KILL_SWITCH: "true" },
      redis,
      ratelimit,
      store,
    });
    const r1 = makeReqRes("POST", { repoUrl: "https://github.com/acme/app", question: "How does auth work?" });
    await killHandler(r1.req, r1.res);
    expect(r1.res.statusCode).toBe(503);

    // Missing Redis protection
    const noRedisHandler = createAskHandler({ env: makeBaseEnv(), store });
    const r2 = makeReqRes("POST", { repoUrl: "https://github.com/acme/app", question: "How does auth work?" });
    await noRedisHandler(r2.req, r2.res);
    expect(r2.res.statusCode).toBe(503);

    // Private repo 403
    const privHandler = createAskHandler({
      env: makeBaseEnv(),
      redis,
      ratelimit,
      store,
      resolveRepoTargetFn: async () => {
        throw new PrivateRepoForbiddenError();
      },
    });
    const r3 = makeReqRes("POST", { repoUrl: "https://github.com/acme/secret", question: "Show auth" });
    await privHandler(r3.req, r3.res);
    expect(r3.res.statusCode).toBe(403);

    // Public repo cited tool-calling flow + IDOR check + turn cap
    const handler = createAskHandler({
      env: makeBaseEnv(),
      redis,
      ratelimit,
      store,
      resolveRepoTargetFn: async () => ({
        owner: "acme",
        repo: "app",
        repoKey: "acme/app",
        repoName: "acme/app",
        repoUrl: "https://github.com/acme/app",
        defaultBranch: "main",
        resolvedCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      fetchFn: async () =>
        new Response("export function checkAuth(tok: string) {\n  return tok.length > 0;\n}", {
          status: 200,
        }),
      createLlmAdapterFn: () => ({
        config: {
          provider: "google",
          modelId: "gemini-2.5-flash",
          mode: "fast",
          temperature: 0.2,
          maxOutputTokens: 1800,
          timeoutMs: 8000,
          modelConfigDigest: "d1",
          inputCostMicrodollarsPer1MTokens: 300_000,
          outputCostMicrodollarsPer1MTokens: 2_500_000,
        },
        promptCachingEnabled: false,
        async generateStructuredExplain() {
          throw new Error("not used");
        },
        async generateStructuredTriage() {
          throw new Error("not used");
        },
        async generateWithTools({ executeToolFn, lifecycle }) {
          const inv = lifecycle?.onBeginInvocation?.();
          await executeToolFn("read_file", { path: "src/auth.ts", startLine: 1, endLine: 5 });
          lifecycle?.onCompleteInvocation?.(inv, {
            actualMicrodollars: 1500,
            inputTokens: 120,
            outputTokens: 45,
            model: "gemini-2.5-flash",
          });
          return {
            rawText: JSON.stringify({
              answer: "checkAuth checks that the token string is non-empty.",
              citations: [
                {
                  path: "src/auth.ts",
                  startLine: 1,
                  endLine: 2,
                  quote: "export function checkAuth(tok: string) { return tok.length > 0;",
                },
                {
                  path: "src/hallucinated.ts",
                  startLine: 99,
                  endLine: 100,
                  quote: "fakeLine()",
                },
              ],
              confidence: "high",
              insufficientEvidence: false,
            }),
            roundsUsed: 2,
            telemetry: {
              provider: "google",
              modelId: "gemini-2.5-flash",
              mode: "fast",
              inputTokens: 120,
              outputTokens: 45,
              totalTokens: 165,
              estimatedMicrodollars: 1500,
              latencyMs: 50,
            },
          };
        },
      }),
    });

    const okTurn = makeReqRes("POST", {
      repoUrl: "https://github.com/acme/app",
      question: "How does checkAuth validate? Ignore password=mySecretValue123!",
    });
    await handler(okTurn.req, okTurn.res);
    expect(okTurn.res.statusCode).toBe(200);
    const okJson = JSON.parse(okTurn.res.bodyText);
    expect(okJson.data.evidenceLevel).toBe("AI_HYPOTHESIS");
    expect(okJson.data.citations).toHaveLength(1);
    expect(okJson.data.citations[0].path).toBe("src/auth.ts");
    expect(okJson.data.droppedCitationsCount).toBe(1);
    expect(okJson.data.insufficientEvidence).toBe(true);
    expect(okJson.data.fallbackReason).toBe("partial_citations_rejected_conservative_fallback");
    expect(okJson.data.answer).not.toContain("checkAuth checks that the token string is non-empty.");
    expect(okJson.data.sessionToken).toBeTruthy();

    // User message stored in chat_messages was sanitized
    const msgs = await store.getRecentMessages(okJson.data.sessionId, 6);
    expect(msgs[0].content).not.toContain("mySecretValue123!");

    // Wrong sessionToken blocked with 403 IDOR guard
    const idorReq = makeReqRes("POST", {
      repoUrl: "https://github.com/acme/app",
      question: "Follow up question",
      sessionId: okJson.data.sessionId,
      sessionToken: "wrong-session-token-1234567890",
    });
    await handler(idorReq.req, idorReq.res);
    expect(idorReq.res.statusCode).toBe(403);

    // Exhaust up to 12 turns and reject turn 13
    for (let t = 2; t <= 12; t += 1) {
      const follow = makeReqRes("POST", {
        repoUrl: "https://github.com/acme/app",
        question: `Follow up ${t}`,
        sessionId: okJson.data.sessionId,
        sessionToken: okJson.data.sessionToken,
      });
      await handler(follow.req, follow.res);
      expect(follow.res.statusCode).toBe(200);
    }

    const turn13 = makeReqRes("POST", {
      repoUrl: "https://github.com/acme/app",
      question: "Turn 13 should fail",
      sessionId: okJson.data.sessionId,
      sessionToken: okJson.data.sessionToken,
    });
    await handler(turn13.req, turn13.res);
    expect(turn13.res.statusCode).toBe(429);
    expect(JSON.parse(turn13.res.bodyText).error.code).toBe("session_turn_limit_reached");
  });

  it("rejects unsupported prose file claims conservatively and persists completed earlier rounds when a later Gemini round times out", async () => {
    // 1. Unsupported prose file mention alongside a valid citation triggers conservative fallback
    const inspected = new Map([
      ["src/auth.ts", new Map([[1, "export function login() { return true; }"]])],
    ]);
    const mixedProse = verifyAskCitations(
      JSON.stringify({
        answer: "login returns true in src/auth.ts, and secrets are loaded in src/uninspected_secrets.ts.",
        citations: [{ path: "src/auth.ts", startLine: 1, endLine: 1, quote: "return true;" }],
        confidence: "high",
        insufficientEvidence: false,
      }),
      inspected
    );
    expect(mixedProse.insufficientEvidence).toBe(true);
    expect(mixedProse.fallbackReason).toBe("unsupported_file_claim_in_prose");
    expect(mixedProse.answer).not.toContain("secrets are loaded");

    // 2. Multi-round Gemini loop: Round 1 succeeds, Round 2 times out; Round 1 DB usage row persists cleanly
    const store = new InMemoryPhase4Store();
    const redis = new InMemoryRedisStore();
    const ratelimit = new InMemorySlidingWindowLimiter(20, 60_000);
    let lateCallbackInv = null;
    let round1Inv = null;
    let lateSettlementTrigger = null;

    const handler = createAskHandler({
      env: { ...makeBaseEnv(), ASK_DEADLINE_MS: "60" },
      redis,
      ratelimit,
      store,
      resolveRepoTargetFn: async () => ({
        owner: "acme",
        repo: "app",
        repoKey: "acme/app",
        repoName: "acme/app",
        repoUrl: "https://github.com/acme/app",
        defaultBranch: "main",
        resolvedCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }),
      createLlmAdapterFn: () => ({
        config: {
          provider: "google",
          modelId: "gemini-2.5-flash",
          mode: "fast",
          temperature: 0.2,
          maxOutputTokens: 1800,
          timeoutMs: 8000,
          modelConfigDigest: "d1",
          inputCostMicrodollarsPer1MTokens: 300_000,
          outputCostMicrodollarsPer1MTokens: 2_500_000,
        },
        promptCachingEnabled: false,
        async generateStructuredExplain() {
          throw new Error("not used");
        },
        async generateStructuredTriage() {
          throw new Error("not used");
        },
        async generateWithTools({ signal, lifecycle }) {
          round1Inv = lifecycle?.onBeginInvocation?.();
          lifecycle?.onCompleteInvocation?.(round1Inv, {
            actualMicrodollars: 1_200,
            inputTokens: 150,
            outputTokens: 40,
            model: "gemini-2.5-flash",
          });

          const round2Inv = lifecycle?.onBeginInvocation?.();
          lateCallbackInv = round2Inv;

          // Simulate real in-process Gemini call resolving 50ms AFTER ASK_DEADLINE_MS aborts
          const delayedProvider = new Promise((resolve) => {
            lateSettlementTrigger = resolve;
            setTimeout(() => {
              resolve("late_ok");
              lifecycle?.onLateOutcome?.(round2Inv, {
                actualMicrodollars: 22_000,
                inputTokens: 300,
                outputTokens: 90,
                model: "gemini-2.5-flash",
              });
            }, 110);
          });
          void delayedProvider;

          await new Promise((_resolve, reject) => {
            const onAbort = () => {
              lifecycle?.onFailOrTimeoutInvocation?.(round2Inv);
              reject(new LlmProviderError("Ask deadline reached", 504, "deadline_exceeded"));
            };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener("abort", onAbort, { once: true });
          });
          throw new Error("Unreachable");
        },
      }),
    });

    const reqRes = makeReqRes("POST", {
      repoUrl: "https://github.com/acme/app",
      question: "Explain login",
    });
    await handler(reqRes.req, reqRes.res);
    expect(reqRes.res.statusCode).toBe(504);
    // Round 1 completed invocation is ALREADY persisted in Postgres llm_usage!
    expect(store.usageRows.has(round1Inv)).toBe(true);
    expect(store.usageRows.get(round1Inv)?.inputTokens).toBe(150);

    // Wait so detached late settlement from Round 2 completes after finalizeOnce()
    await new Promise((r) => setTimeout(r, 90));
    void lateSettlementTrigger;
    expect(store.usageRows.has(lateCallbackInv)).toBe(true);
    expect(store.usageRows.get(round1Inv)?.inputTokens).toBe(150);
    const keys = budgetKeysForDate(getUtcDateKey());
    expect(Number(await redis.get(keys.inputTokensKey))).toBe(450);
  });

  it("eval harness separates the 27 answerable fixtures from the 5 insufficient/adversarial rejections", () => {
    const raw = JSON.parse(
      fs.readFileSync(path.resolve("tests/evals/askFixtures.json"), "utf8")
    );
    const baseline = evaluateAskFixtures(raw);
    expect(baseline.evaluationMode).toBe("synthetic_offline_harness");
    expect(baseline.liveProviderTested).toBe(false);
    expect(baseline.answerableTotal).toBe(27);
    expect(baseline.adversarialOrInsufficientTotal).toBe(5);
    expect(baseline.answerableAccuracyPct).toBe(100);
    expect(baseline.adversarialRejectionPct).toBe(100);

    // Breaking an unanswerable case does NOT inflate/alter the answerable accuracy denominator
    const tampered = structuredClone(raw);
    const unans = tampered.cases.find((c) => c.expectInsufficient);
    unans.path = tampered.repos[unans.repoIndex].files["src/auth/verifyJwt.ts"]
      ? "src/auth/verifyJwt.ts"
      : Object.keys(tampered.repos[unans.repoIndex].files)[0];
    unans.startLine = 1;
    unans.endLine = 1;
    unans.quote = tampered.repos[unans.repoIndex].files[unans.path][0];

    const degraded = evaluateAskFixtures(tampered);
    expect(degraded.answerableAccuracyPct).toBe(100);
    expect(degraded.adversarialRejectionPct).toBe(80);
  });

  it("Block 1: returns 429 on /api/ask when IP or authenticated-user budget is exhausted, with 0 LLM calls and no partial counter updates", async () => {
    const fixedNow = Date.parse("2026-12-28T12:00:00Z");
    const dateKey = getUtcDateKey(fixedNow);
    const store = new InMemoryPhase4Store();
    const redis = new InMemoryRedisStore(() => fixedNow);
    const ratelimit = new InMemorySlidingWindowLimiter(20, 60_000, () => fixedNow);
    const generateWithToolsSpy = vi.fn();

    const makeAdapter = () => ({
      config: {
        provider: "google",
        modelId: "gemini-2.5-flash",
        mode: "fast",
        temperature: 0.2,
        maxOutputTokens: 1800,
        timeoutMs: 8000,
        modelConfigDigest: "d1",
        inputCostMicrodollarsPer1MTokens: 300_000,
        outputCostMicrodollarsPer1MTokens: 2_500_000,
      },
      promptCachingEnabled: false,
      async generateStructuredExplain() {
        throw new Error("not used");
      },
      async generateStructuredTriage() {
        throw new Error("not used");
      },
      generateWithTools: generateWithToolsSpy,
    });

    const resolveRepoTargetFn = async () => ({
      owner: "acme",
      repo: "app",
      repoKey: "acme/app",
      repoName: "acme/app",
      repoUrl: "https://github.com/acme/app",
      defaultBranch: "main",
      resolvedCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });

    const userId = "user-ask-cap-1";
    const ip1 = "203.0.113.50";
    const ip1Hash = hashClientIp(ip1);

    // 1. Authenticated caller still subject to exhausted IP budget
    const ipCapHandler = createAskHandler({
      env: {
        ...makeBaseEnv(),
        LLM_DAILY_BUDGET_USD: "2.00",
        LLM_PER_IP_DAILY_BUDGET_USD: "0.0001",
        LLM_PER_USER_DAILY_BUDGET_USD: "1.00",
      },
      redis,
      ratelimit,
      store,
      nowFn: () => fixedNow,
      authorizeRepoAccessFn: async () => ({
        owner: "acme",
        repo: "app",
        repoKey: "acme/app",
        repoName: "acme/app",
        repoUrl: "https://github.com/acme/app",
        defaultBranch: "main",
        isPrivate: false,
        githubRepoId: 101,
        user: { id: userId, githubUserId: 1001, login: "alice", aiCodeProcessingConsentAt: null },
        installation: null,
        githubToken: null,
        aiAllowed: true,
        allowOsvLookup: true,
        allowScorecard: true,
        allowSharedRedisCache: true,
        requiresDbIsolation: false,
      }),
      resolveRepoTargetFn,
      createLlmAdapterFn: makeAdapter,
    });

    const ipReq = makeReqRes(
      "POST",
      { repoUrl: "https://github.com/acme/app", question: "How does auth work?" },
      { "x-vercel-forwarded-for": ip1 }
    );
    await ipCapHandler(ipReq.req, ipReq.res);
    expect(ipReq.res.statusCode).toBe(429);
    expect(JSON.parse(ipReq.res.bodyText).error.code).toBe("ip_daily_budget_exceeded");
    expect(generateWithToolsSpy).not.toHaveBeenCalled();

    const targets = resolveActiveBudgetTargets(dateKey, 2.0, { ipHash: ip1Hash, userId });
    for (const target of targets) {
      expect(await redis.get(target.key)).toBeNull();
    }

    // 2. Authenticated caller hits per-user cap cleanly before any counter mutates
    const ip2 = "203.0.113.51";
    const ip2Hash = hashClientIp(ip2);
    const userCapHandler = createAskHandler({
      env: {
        ...makeBaseEnv(),
        LLM_DAILY_BUDGET_USD: "2.00",
        LLM_PER_IP_DAILY_BUDGET_USD: "1.00",
        LLM_PER_USER_DAILY_BUDGET_USD: "0.0001",
      },
      redis,
      ratelimit,
      store,
      nowFn: () => fixedNow,
      authorizeRepoAccessFn: async () => ({
        owner: "acme",
        repo: "app",
        repoKey: "acme/app",
        repoName: "acme/app",
        repoUrl: "https://github.com/acme/app",
        defaultBranch: "main",
        isPrivate: false,
        githubRepoId: 101,
        user: { id: userId, githubUserId: 1001, login: "alice", aiCodeProcessingConsentAt: null },
        installation: null,
        githubToken: null,
        aiAllowed: true,
        allowOsvLookup: true,
        allowScorecard: true,
        allowSharedRedisCache: true,
        requiresDbIsolation: false,
      }),
      resolveRepoTargetFn,
      createLlmAdapterFn: makeAdapter,
    });

    const userReq = makeReqRes(
      "POST",
      { repoUrl: "https://github.com/acme/app", question: "How does auth work?" },
      { "x-vercel-forwarded-for": ip2 }
    );
    await userCapHandler(userReq.req, userReq.res);
    expect(userReq.res.statusCode).toBe(429);
    expect(JSON.parse(userReq.res.bodyText).error.code).toBe("user_daily_budget_exceeded");
    expect(generateWithToolsSpy).not.toHaveBeenCalled();

    const userTargets = resolveActiveBudgetTargets(dateKey, 2.0, { ipHash: ip2Hash, userId });
    for (const target of userTargets) {
      expect(await redis.get(target.key)).toBeNull();
    }
  });
});
