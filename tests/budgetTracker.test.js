import { describe, expect, it } from "vitest";
import {
  ASK_SAFETY_MARGIN_MS,
  PLATFORM_ASK_MAX_DURATION_MS,
  resolveEffectiveAskDeadlineMs,
} from "../src/lib/config/platformLimits.ts";
import {
  budgetKeysForDate,
  createBudgetInvocationTracker,
  getUtcDateKey,
  InMemoryRedisStore,
  reconcileDailyBudget,
  recordLateUsageSettlement,
  releaseReservedBudgetOnError,
  reserveDailyBudget,
  resolveActiveBudgetTargets,
} from "../src/lib/protection/redisProtection.ts";

describe("Phase 4 Clamped Vercel Deadlines & Concurrent Budget Settlement", () => {
  it("never permits env vars to raise ASK_DEADLINE_MS above Vercel maxDuration minus safety margin", () => {
    const baseline = resolveEffectiveAskDeadlineMs({});
    expect(baseline.platformMaxDurationMs).toBe(PLATFORM_ASK_MAX_DURATION_MS);
    expect(baseline.maxSafeDeadlineMs).toBe(PLATFORM_ASK_MAX_DURATION_MS - ASK_SAFETY_MARGIN_MS);
    expect(baseline.effectiveDeadlineMs).toBe(8_200);
    expect(baseline.clampedByPlatform).toBe(false);

    // Attempt to force unsafe 30s deadline via env vars
    const inflated = resolveEffectiveAskDeadlineMs({
      ASK_DEADLINE_MS: "28000",
      FUNCTION_MAX_DURATION_SECONDS: "60",
      VERCEL_MAX_DURATION_SECONDS: "60",
    });
    expect(inflated.effectiveDeadlineMs).toBe(8_200);
    expect(inflated.clampedByPlatform).toBe(true);

    // Lowering deadline safely IS permitted
    const lowered = resolveEffectiveAskDeadlineMs({ ASK_DEADLINE_MS: "5000" });
    expect(lowered.effectiveDeadlineMs).toBe(5_000);
    expect(lowered.clampedByPlatform).toBe(false);
  });

  function makeHooks(redis, dateKey, dailyBudgetUsd) {
    return {
      onRelease: async (amt) => {
        await releaseReservedBudgetOnError(redis, {
          reservedMicrodollars: amt,
          dateKey,
          dailyBudgetUsd,
        });
      },
      onReconcile: async (summary) => {
        await reconcileDailyBudget(redis, {
          reservedMicrodollars: summary.reservedMicrodollars,
          actualMicrodollars: summary.actualMicrodollars,
          inputTokens: summary.inputTokens,
          outputTokens: summary.outputTokens,
          dailyBudgetUsd,
          dateKey,
        });
      },
      onLateSettle: async (settlement) => {
        await recordLateUsageSettlement(redis, {
          invocationId: settlement.invocationId,
          deltaMicrodollars: settlement.deltaMicrodollars,
          inputTokens: settlement.inputTokens,
          outputTokens: settlement.outputTokens,
          incrementRequests: settlement.incrementRequests,
          dailyBudgetUsd,
          dateKey,
        });
      },
    };
  }

  it("handles Case 1 pre-Gemini failure (full release) and Case 2 exact reconciliation", async () => {
    const redis = new InMemoryRedisStore();
    const dateKey = getUtcDateKey();
    const dailyBudgetUsd = 2;
    const keys = budgetKeysForDate(dateKey);

    await reserveDailyBudget(redis, { reserveMicrodollars: 10_000, dailyBudgetUsd, dateKey });
    const t1 = createBudgetInvocationTracker(10_000, makeHooks(redis, dateKey, dailyBudgetUsd));
    expect(await t1.finalizeOnce()).toBe("case1_release");
    expect(Number(await redis.get(keys.spendKey))).toBe(0);

    await reserveDailyBudget(redis, { reserveMicrodollars: 10_000, dailyBudgetUsd, dateKey });
    const t2 = createBudgetInvocationTracker(10_000, makeHooks(redis, dateKey, dailyBudgetUsd));
    const inv1 = t2.beginInvocation();
    t2.completeInvocation(inv1, { actualMicrodollars: 3_500, inputTokens: 200, outputTokens: 80 });
    expect(await t2.finalizeOnce()).toBe("case2_reconcile");
    expect(Number(await redis.get(keys.spendKey))).toBe(3_500);
    expect(Number(await redis.get(keys.inputTokensKey))).toBe(200);
    expect(Number(await redis.get(keys.outputTokensKey))).toBe(80);
  });

  it("retains conservative reservation on parallel split timeout and applies upward-only late settlement", async () => {
    const redis = new InMemoryRedisStore();
    const dateKey = getUtcDateKey();
    const dailyBudgetUsd = 2;
    const keys = budgetKeysForDate(dateKey);

    // Reserved $0.01 (10_000 microdollars)
    await reserveDailyBudget(redis, { reserveMicrodollars: 10_000, dailyBudgetUsd, dateKey });
    const tracker = createBudgetInvocationTracker(10_000, makeHooks(redis, dateKey, dailyBudgetUsd));

    const invCompleted = tracker.beginInvocation();
    const invTimedOut = tracker.beginInvocation();

    // Call 1 finishes ($0.004 = 4_000), Call 2 times out concurrently
    tracker.completeInvocation(invCompleted, {
      actualMicrodollars: 4_000,
      inputTokens: 100,
      outputTokens: 50,
    });
    tracker.failOrTimeoutInvocation(invTimedOut);

    // Parallel split forces Case 3 (retains $0.010, NOT Case 2)
    expect(await tracker.finalizeOnce()).toBe("case3_retain_ambiguous");
    expect(Number(await redis.get(keys.spendKey))).toBe(10_000);
    expect(Number(await redis.get(keys.inputTokensKey))).toBe(100);

    // Call 2 resolves late with $0.030 (30_000); cumulative actual = 34_000 => upward delta +24_000
    await tracker.recordLateUsage(invTimedOut, {
      actualMicrodollars: 30_000,
      inputTokens: 500,
      outputTokens: 200,
    });
    expect(Number(await redis.get(keys.spendKey))).toBe(34_000);
    expect(Number(await redis.get(keys.inputTokensKey))).toBe(600);
    expect(Number(await redis.get(keys.outputTokensKey))).toBe(250);

    // Duplicate late callback does NOT double count
    await tracker.recordLateUsage(invTimedOut, {
      actualMicrodollars: 30_000,
      inputTokens: 500,
      outputTokens: 200,
    });
    expect(Number(await redis.get(keys.spendKey))).toBe(34_000);
    expect(Number(await redis.get(keys.inputTokensKey))).toBe(600);
  });

  it("increments tokens even when deltaMicrodollars === 0 (never refunds) and retries cleanly after transient Redis error", async () => {
    const redis = new InMemoryRedisStore();
    const dateKey = getUtcDateKey();
    const dailyBudgetUsd = 2;
    const keys = budgetKeysForDate(dateKey);

    await reserveDailyBudget(redis, { reserveMicrodollars: 10_000, dailyBudgetUsd, dateKey });

    let failNextLateRedis = true;
    const tracker = createBudgetInvocationTracker(10_000, {
      ...makeHooks(redis, dateKey, dailyBudgetUsd),
      onLateSettle: async (settlement) => {
        if (failNextLateRedis) {
          failNextLateRedis = false;
          throw new Error("Simulated transient Redis timeout");
        }
        await recordLateUsageSettlement(redis, {
          invocationId: settlement.invocationId,
          deltaMicrodollars: settlement.deltaMicrodollars,
          inputTokens: settlement.inputTokens,
          outputTokens: settlement.outputTokens,
          incrementRequests: settlement.incrementRequests,
          dailyBudgetUsd,
          dateKey,
        });
      },
    });

    const inv = tracker.beginInvocation();
    tracker.failOrTimeoutInvocation(inv);
    expect(await tracker.finalizeOnce()).toBe("case3_retain_ambiguous");
    expect(Number(await redis.get(keys.spendKey))).toBe(10_000);

    // Transient failure during first late usage delivery
    await expect(
      tracker.recordLateUsage(inv, {
        actualMicrodollars: 4_000,
        inputTokens: 250,
        outputTokens: 120,
      })
    ).rejects.toThrow(/Simulated transient Redis timeout/);

    // Retry must succeed because local state did NOT mark invocation settled prematurely
    const retryRes = await tracker.recordLateUsage(inv, {
      actualMicrodollars: 4_000,
      inputTokens: 250,
      outputTokens: 120,
    });
    expect(retryRes.applied).toBe(true);

    // Spend stays at conservative 10_000 (no refund on delta=0), tokens STILL incremented!
    expect(Number(await redis.get(keys.spendKey))).toBe(10_000);
    expect(Number(await redis.get(keys.inputTokensKey))).toBe(250);
    expect(Number(await redis.get(keys.outputTokensKey))).toBe(120);
  });

  it("Block 1: enforces independent Global + User + IP daily caps atomically with zero partial counter corruption", async () => {
    const redis = new InMemoryRedisStore();
    const dateKey = "2026-12-28";
    const dailyBudgetUsd = 2.0; // 2_000_000 global
    const perIpDailyBudgetUsd = 0.05; // 50_000 per IP
    const perUserDailyBudgetUsd = 0.075; // 75_000 per user
    const globalKey = budgetKeysForDate(dateKey).spendKey;
    const ip1 = "iphash_alpha";
    const ip2 = "iphash_beta";
    const user1 = "user-uuid-1";
    const targetsIp1User1 = resolveActiveBudgetTargets(dateKey, dailyBudgetUsd, {
      ipHash: ip1,
      userId: user1,
      perIpDailyBudgetUsd,
      perUserDailyBudgetUsd,
    });
    const ip1Key = targetsIp1User1.find((t) => t.scope === "ip").key;
    const user1Key = targetsIp1User1.find((t) => t.scope === "user").key;

    // 1. Authenticated user CANNOT bypass IP cap: reserve 30k twice from same (user1, ip1)
    const r1 = await reserveDailyBudget(redis, {
      reserveMicrodollars: 30_000,
      dailyBudgetUsd,
      dateKey,
      ipHash: ip1,
      userId: user1,
      perIpDailyBudgetUsd,
      perUserDailyBudgetUsd,
    });
    expect(r1.allowed).toBe(true);
    expect(Number(await redis.get(globalKey))).toBe(30_000);
    expect(Number(await redis.get(ip1Key))).toBe(30_000);
    expect(Number(await redis.get(user1Key))).toBe(30_000);

    // Second 30k pushes ip1 to 60k > 50k cap -> MUST fail BEFORE mutating global, ip1, OR user1!
    const r2BlockedByIp = await reserveDailyBudget(redis, {
      reserveMicrodollars: 30_000,
      dailyBudgetUsd,
      dateKey,
      ipHash: ip1,
      userId: user1,
      perIpDailyBudgetUsd,
      perUserDailyBudgetUsd,
    });
    expect(r2BlockedByIp.allowed).toBe(false);
    expect(r2BlockedByIp.blockedScope).toBe("ip");
    expect(Number(await redis.get(globalKey))).toBe(30_000);
    expect(Number(await redis.get(ip1Key))).toBe(30_000);
    expect(Number(await redis.get(user1Key))).toBe(30_000);

    // 2. Switching to ip2 allows user1 up to perUser cap (80k), then blocks at user cap without polluting global/ip2
    const r3 = await reserveDailyBudget(redis, {
      reserveMicrodollars: 40_000,
      dailyBudgetUsd,
      dateKey,
      ipHash: ip2,
      userId: user1,
      perIpDailyBudgetUsd,
      perUserDailyBudgetUsd,
    });
    expect(r3.allowed).toBe(true);
    expect(Number(await redis.get(globalKey))).toBe(70_000);
    expect(Number(await redis.get(user1Key))).toBe(70_000);

    const ip2Key = resolveActiveBudgetTargets(dateKey, dailyBudgetUsd, {
      ipHash: ip2,
      perIpDailyBudgetUsd,
    }).find((t) => t.scope === "ip").key;
    expect(Number(await redis.get(ip2Key))).toBe(40_000);

    const r4BlockedByUser = await reserveDailyBudget(redis, {
      reserveMicrodollars: 10_000, // 40k + 10k = 50k <= 50k ip2 cap, but 70k + 10k = 80k > 75k user cap
      dailyBudgetUsd,
      dateKey,
      ipHash: ip2,
      userId: user1,
      perIpDailyBudgetUsd,
      perUserDailyBudgetUsd,
    });
    expect(r4BlockedByUser.allowed).toBe(false);
    expect(r4BlockedByUser.blockedScope).toBe("user");
    expect(Number(await redis.get(globalKey))).toBe(70_000);
    expect(Number(await redis.get(ip2Key))).toBe(40_000);
    expect(Number(await redis.get(user1Key))).toBe(70_000);

    // 3. Reconcile, Release & Late Settlement synchronize ALL active counters accurately
    await reconcileDailyBudget(redis, {
      reservedMicrodollars: 40_000,
      actualMicrodollars: 25_000, // -15k delta across global, ip2, user1
      inputTokens: 100,
      outputTokens: 50,
      dailyBudgetUsd,
      dateKey,
      ipHash: ip2,
      userId: user1,
      perIpDailyBudgetUsd,
      perUserDailyBudgetUsd,
    });
    expect(Number(await redis.get(globalKey))).toBe(55_000);
    expect(Number(await redis.get(ip2Key))).toBe(25_000);
    expect(Number(await redis.get(user1Key))).toBe(55_000);

    await releaseReservedBudgetOnError(redis, {
      reservedMicrodollars: 10_000,
      dailyBudgetUsd,
      dateKey,
      ipHash: ip1,
      userId: user1,
      perIpDailyBudgetUsd,
      perUserDailyBudgetUsd,
    });
    expect(Number(await redis.get(globalKey))).toBe(45_000);
    expect(Number(await redis.get(ip1Key))).toBe(20_000);
    expect(Number(await redis.get(user1Key))).toBe(45_000);

    const lateRes = await recordLateUsageSettlement(redis, {
      invocationId: "tri-late-inv-1",
      deltaMicrodollars: 12_000,
      inputTokens: 40,
      outputTokens: 20,
      dailyBudgetUsd,
      dateKey,
      ipHash: ip1,
      userId: user1,
      perIpDailyBudgetUsd,
      perUserDailyBudgetUsd,
    });
    expect(lateRes.applied).toBe(true);
    expect(Number(await redis.get(globalKey))).toBe(57_000);
    expect(Number(await redis.get(ip1Key))).toBe(32_000);
    expect(Number(await redis.get(user1Key))).toBe(57_000);
  });
});
