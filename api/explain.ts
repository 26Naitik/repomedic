import type { IncomingMessage, ServerResponse } from "node:http";
import { GHError } from "../src/services/githubApi.js";
import {
  EXPLAIN_PROMPT_VERSION,
  ExplainRequestSchema,
} from "../src/lib/api/contracts.ts";
import {
  applySecurityAndCorsHeaders,
  extractClientIp,
  generateRequestId,
  hashClientIp,
  logEvent,
  readJsonBody,
  sendApiError,
  sendApiJson,
} from "../src/lib/api/http.ts";
import {
  AiConsentForbiddenError,
  authorizeRepoAccess,
  AuthRequiredError,
  type RepoAccessDecision,
} from "../src/lib/auth/authorizeRepoAccess.ts";
import { readSessionCookie, verifyCsrfHeader } from "../src/lib/auth/session.ts";
import { getDatabaseClient, isDatabaseConfigured } from "../src/lib/db/client.ts";
import { createDrizzlePhase4Store, type Phase4Store } from "../src/lib/db/repositories.ts";
import {
  buildServerEvidenceBundle,
  InvalidRepoUrlError,
  PrivateRepoForbiddenError,
  type BuildServerEvidenceDeps,
} from "../src/lib/evidence/builder.ts";
import {
  createGitHubAppAdapter,
  InstallationAccessError,
  type GitHubAppAdapter,
} from "../src/lib/githubApp/appAuth.ts";
import {
  buildExplainCacheKey,
  buildExplainPrompt,
  validateAndGroundExplainOutput,
} from "../src/lib/explain/promptAndValidator.ts";
import {
  createGoogleGeminiAdapter,
  estimateReservationMicrodollars,
  LlmConfigError,
  LlmProviderError,
  type LlmAdapter,
} from "../src/lib/llm/adapter.ts";
import {
  createUpstashProtection,
  getCachedExplain,
  getUtcDateKey,
  isKillSwitchEnabled,
  parseDailyBudgetUsd,
  parsePerIpDailyBudgetUsd,
  parsePerUserDailyBudgetUsd,
  reconcileDailyBudget,
  recordCacheHit,
  releaseReservedBudgetOnError,
  reserveDailyBudget,
  setCachedExplain,
  type RateLimiterLike,
  type RedisLike,
} from "../src/lib/protection/redisProtection.ts";

export interface ExplainHandlerDeps {
  env?: Record<string, string | undefined>;
  redis?: RedisLike;
  ratelimit?: RateLimiterLike;
  store?: Phase4Store | null;
  appAdapter?: GitHubAppAdapter;
  authorizeRepoAccessFn?: typeof authorizeRepoAccess;
  evidenceDeps?: BuildServerEvidenceDeps;
  createLlmAdapterFn?: (mode: "fast" | "reasoning") => LlmAdapter;
  fetchFn?: typeof globalThis.fetch;
  nowFn?: () => number;
}

export function createExplainHandler(deps: ExplainHandlerDeps = {}) {
  return async function explainHandler(
    req: IncomingMessage & { body?: unknown },
    res: ServerResponse
  ) {
    const env = deps.env || process.env;
    const nowMs = deps.nowFn ? deps.nowFn() : Date.now();
    const requestId = generateRequestId();
    const cors = applySecurityAndCorsHeaders(req, res, "POST, OPTIONS", env);

    if (!cors.allowed) {
      return sendApiError(res, 403, requestId, "cors_origin_denied", "Origin not allowed.");
    }
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method !== "POST") {
      return sendApiError(res, 405, requestId, "method_not_allowed", "Only POST is supported.");
    }

    // 1. Kill switch guard
    if (isKillSwitchEnabled(env)) {
      logEvent("warn", "api_explain_kill_switch", { requestId });
      return sendApiError(
        res,
        503,
        requestId,
        "llm_kill_switch_active",
        "AI explanation service is temporarily disabled via LLM_KILL_SWITCH."
      );
    }

    // 2. Parse + validate request body with Zod
    const bodyResult = await readJsonBody(req, 16_384);
    if (!bodyResult.ok) {
      return sendApiError(res, bodyResult.status, requestId, bodyResult.code, bodyResult.message);
    }

    const parsedReq = ExplainRequestSchema.safeParse(bodyResult.data);
    if (!parsedReq.success) {
      return sendApiError(
        res,
        400,
        requestId,
        "invalid_request",
        parsedReq.error.issues[0]?.message || "Invalid explain request payload.",
        { issues: parsedReq.error.issues.map((i) => i.message) }
      );
    }

    const { repoUrl, mode, bypassCache } = parsedReq.data;

    // 3. Resolve Redis protection + LLM adapter (fail closed if unconfigured)
    const upstash =
      deps.redis && deps.ratelimit
        ? { redis: deps.redis, ratelimit: deps.ratelimit }
        : createUpstashProtection(env);

    if (!upstash) {
      logEvent("error", "api_explain_redis_unconfigured", { requestId });
      return sendApiError(
        res,
        503,
        requestId,
        "protection_unconfigured",
        "Redis cache and budget protection must be configured before calling AI explanations."
      );
    }

    let llmAdapter: LlmAdapter;
    try {
      llmAdapter = deps.createLlmAdapterFn
        ? deps.createLlmAdapterFn(mode)
        : createGoogleGeminiAdapter(mode, { env });
    } catch (err) {
      if (err instanceof LlmConfigError) {
        logEvent("error", "api_explain_llm_unconfigured", {
          requestId,
          code: err.code,
        });
        return sendApiError(res, err.status, requestId, err.code, err.message);
      }
      return sendApiError(
        res,
        500,
        requestId,
        "llm_init_failed",
        "Failed to initialize LLM provider."
      );
    }

    // 4. Per-IP sliding-window rate limit (fail closed if Redis is unreachable)
    const ipHash = hashClientIp(extractClientIp(req));
    let rlResult;
    try {
      rlResult = await upstash.ratelimit.limit(ipHash);
    } catch (rlErr) {
      logEvent("error", "api_explain_ratelimit_unavailable", {
        requestId,
        error: rlErr,
      });
      return sendApiError(
        res,
        503,
        requestId,
        "protection_unavailable",
        "Rate-limit protection service is temporarily unavailable."
      );
    }
    if (!rlResult.success) {
      logEvent("warn", "api_explain_rate_limited", {
        requestId,
        ipHash,
        limit: rlResult.limit,
      });
      res.setHeader(
        "Retry-After",
        String(Math.max(1, Math.ceil((rlResult.reset - nowMs) / 1000)))
      );
      return sendApiError(
        res,
        429,
        requestId,
        "rate_limit_exceeded",
        "Too many explanation requests from this client. Please retry shortly."
      );
    }

    // 5. Server-side access policy + repository analysis & evidence assembly
    if (readSessionCookie(req, env, nowMs) && !verifyCsrfHeader(req)) {
      return sendApiError(
        res,
        403,
        requestId,
        "csrf_token_invalid",
        "Missing or invalid CSRF verification token."
      );
    }

    let store: Phase4Store | null = deps.store ?? null;
    if (!store && isDatabaseConfigured(env)) {
      const db = getDatabaseClient(env);
      if (db) store = createDrizzlePhase4Store(db);
    }
    const appAdapter = deps.appAdapter || createGitHubAppAdapter(env);

    const abortController = new AbortController();
    res.on?.("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    let accessDecision: RepoAccessDecision | null = null;
    const hasCustomMock = Boolean(deps.evidenceDeps?.analyzeRepoFn);
    const shouldAuthorize = Boolean(
      deps.authorizeRepoAccessFn || readSessionCookie(req, env, nowMs) || !hasCustomMock
    );

    let bundle;
    try {
      if (shouldAuthorize) {
        const authorizeFn = deps.authorizeRepoAccessFn || authorizeRepoAccess;
        accessDecision = await authorizeFn({
          req,
          repoUrl,
          requiresAi: true,
          store,
          appAdapter,
          env,
          fetchFn: deps.fetchFn,
          signal: abortController.signal,
        });
      }

      const built = await buildServerEvidenceBundle(repoUrl, {
        githubToken: accessDecision ? accessDecision.githubToken : env.GITHUB_SERVER_TOKEN || null,
        allowPrivateAuthorized: Boolean(accessDecision?.isPrivate && accessDecision.aiAllowed),
        allowOsvLookup: accessDecision ? accessDecision.allowOsvLookup : true,
        allowScorecard: accessDecision ? accessDecision.allowScorecard : true,
        signal: abortController.signal,
        nowMs,
        deps: deps.evidenceDeps,
      });
      bundle = built.bundle;
    } catch (err) {
      if (
        err instanceof InvalidRepoUrlError ||
        err instanceof PrivateRepoForbiddenError ||
        err instanceof AuthRequiredError ||
        err instanceof AiConsentForbiddenError ||
        err instanceof InstallationAccessError
      ) {
        logEvent("warn", "api_explain_repo_rejected", {
          requestId,
          code: err.code,
        });
        return sendApiError(res, err.status, requestId, err.code, err.message);
      }
      if (err instanceof GHError) {
        const mappedStatus =
          err.status === 404 ? 404 : err.code === "rate_limit" || err.status === 429 ? 429 : 502;
        logEvent("warn", "api_explain_github_error", {
          requestId,
          status: err.status,
          code: err.code,
        });
        return sendApiError(
          res,
          mappedStatus,
          requestId,
          `github_${err.code}`,
          err.message
        );
      }
      logEvent("error", "api_explain_evidence_failed", {
        requestId,
        error: err,
      });
      return sendApiError(
        res,
        502,
        requestId,
        "evidence_collection_failed",
        "Unable to collect verified repository evidence from upstream APIs."
      );
    }

    // 6. Cache lookup BEFORE reserving LLM budget ($0 cache hits) — strictly skipped for private repos!
    const useSharedRedisCache =
      !bundle.isPrivate && (accessDecision ? accessDecision.allowSharedRedisCache : true);

    const cacheKey = buildExplainCacheKey({
      provider: llmAdapter.config.provider,
      modelId: llmAdapter.config.modelId,
      modelConfigDigest: llmAdapter.config.modelConfigDigest,
      promptVersion: EXPLAIN_PROMPT_VERSION,
      scoringVersion: bundle.scoringVersion,
      resolvedCommitSha: bundle.resolvedCommitSha,
      repoKey: bundle.repoKey,
      mode,
    });

    const dateKey = getUtcDateKey(nowMs);
    const dailyBudgetUsd = parseDailyBudgetUsd(env);

    if (useSharedRedisCache && !bypassCache) {
      let cached: Record<string, any> | null = null;
      try {
        cached = await getCachedExplain<Record<string, any>>(upstash.redis, cacheKey);
      } catch (cacheErr) {
        logEvent("error", "api_explain_cache_unavailable", {
          requestId,
          error: cacheErr,
        });
        return sendApiError(
          res,
          503,
          requestId,
          "protection_unavailable",
          "Cache and budget protection service is temporarily unavailable."
        );
      }

      if (cached && cached.explanation) {
        await recordCacheHit(upstash.redis, dateKey).catch((hitErr) => {
          logEvent("warn", "api_explain_cache_telemetry_failed", {
            requestId,
            error: hitErr,
          });
        });
        logEvent("info", "api_explain_cache_hit", {
          requestId,
          repoKey: bundle.repoKey,
          resolvedCommitSha: bundle.resolvedCommitSha,
          mode,
          modelId: llmAdapter.config.modelId,
        });
        return sendApiJson(res, 200, {
          ok: true,
          requestId,
          data: {
            ...cached,
            cached: true,
            telemetry: {
              ...(cached.telemetry || {}),
              costMicrodollars: 0,
              cacheHit: true,
            },
          },
        });
      }
    }

    // 7. Build anti-injection prompt + atomically reserve daily budget BEFORE calling Gemini
    const { systemInstruction, userPrompt } = buildExplainPrompt(bundle);
    const reserveMicrodollars = estimateReservationMicrodollars(
      systemInstruction.length + userPrompt.length,
      llmAdapter.config
    );

    const perIpDailyBudgetUsd = parsePerIpDailyBudgetUsd(env, dailyBudgetUsd);
    const perUserDailyBudgetUsd = parsePerUserDailyBudgetUsd(env, dailyBudgetUsd);
    const authenticatedUserId = accessDecision?.user?.id ?? null;

    let reservation;
    try {
      reservation = await reserveDailyBudget(upstash.redis, {
        reserveMicrodollars,
        dailyBudgetUsd,
        dateKey,
        ipHash,
        userId: authenticatedUserId,
        perIpDailyBudgetUsd,
        perUserDailyBudgetUsd,
      });
    } catch (reserveErr) {
      logEvent("error", "api_explain_budget_unavailable", {
        requestId,
        error: reserveErr,
      });
      return sendApiError(
        res,
        503,
        requestId,
        "protection_unavailable",
        "Daily spending budget protection is temporarily unavailable."
      );
    }

    if (!reservation.allowed) {
      const blockedScope = reservation.blockedScope || "global";
      const errCode =
        blockedScope === "ip"
          ? "ip_daily_budget_exceeded"
          : blockedScope === "user"
            ? "user_daily_budget_exceeded"
            : "daily_budget_exceeded";
      const errMessage =
        blockedScope === "ip"
          ? "Your network IP has reached its daily AI explanation spending limit. Try again tomorrow UTC."
          : blockedScope === "user"
            ? "Your account has reached its daily AI explanation spending limit. Try again tomorrow UTC."
            : "Daily AI explanation spending budget has been reached. Try again tomorrow UTC or use cached analyses.";
      logEvent("warn", "api_explain_daily_budget_exceeded", {
        requestId,
        dateKey,
        blockedScope,
        currentMicrodollars: reservation.resultingMicrodollars,
        capMicrodollars: reservation.capMicrodollars,
      });
      return sendApiError(
        res,
        429,
        requestId,
        errCode,
        errMessage
      );
    }

    // 8. Invoke Gemini adapter & reconcile actual microdollars atomically
    let llmResult;
    try {
      llmResult = await llmAdapter.generateStructuredExplain({
        systemInstruction,
        userPrompt,
        signal: abortController.signal,
      });
    } catch (err) {
      await releaseReservedBudgetOnError(upstash.redis, {
        reservedMicrodollars: reserveMicrodollars,
        dateKey,
        dailyBudgetUsd,
        ipHash,
        userId: authenticatedUserId,
        perIpDailyBudgetUsd,
        perUserDailyBudgetUsd,
      }).catch((releaseErr) => {
        logEvent("error", "api_explain_budget_release_failed", {
          requestId,
          error: releaseErr,
        });
      });

      if (err instanceof LlmProviderError) {
        logEvent("warn", "api_explain_provider_error", {
          requestId,
          code: err.code,
          status: err.status,
        });
        return sendApiError(res, err.status, requestId, err.code, err.message);
      }

      logEvent("error", "api_explain_unexpected_llm_error", {
        requestId,
        error: err,
      });
      return sendApiError(
        res,
        502,
        requestId,
        "llm_provider_error",
        "AI provider encountered an unexpected failure."
      );
    }

    const validatedExplanation = validateAndGroundExplainOutput(llmResult.rawText, bundle);

    try {
      const reconciliation = await reconcileDailyBudget(upstash.redis, {
        reservedMicrodollars: reserveMicrodollars,
        actualMicrodollars: llmResult.telemetry.estimatedMicrodollars,
        inputTokens: llmResult.telemetry.inputTokens,
        outputTokens: llmResult.telemetry.outputTokens,
        dailyBudgetUsd,
        dateKey,
        ipHash,
        userId: authenticatedUserId,
        perIpDailyBudgetUsd,
        perUserDailyBudgetUsd,
      });

      if (reconciliation.alertTriggered80Pct) {
        logEvent("warn", "llm_budget_alert_80pct", {
          requestId,
          dateKey,
          spentMicrodollars: reconciliation.spentMicrodollars,
          dailyBudgetUsd,
        });
      }
    } catch (reconcileErr) {
      logEvent("error", "api_explain_reconcile_failed", {
        requestId,
        dateKey,
        reservedMicrodollars: reserveMicrodollars,
        actualMicrodollars: llmResult.telemetry.estimatedMicrodollars,
        error: reconcileErr,
      });
    }

    const responsePayload = {
      repoKey: bundle.repoKey,
      repoName: bundle.repoName,
      repoUrl: bundle.repoUrl,
      resolvedCommitSha: bundle.resolvedCommitSha,
      scoringVersion: bundle.scoringVersion,
      promptVersion: EXPLAIN_PROMPT_VERSION,
      provider: llmAdapter.config.provider,
      modelId: llmAdapter.config.modelId,
      mode,
      cached: false,
      summaryMetrics: bundle.summaryMetrics,
      dataCoverageNotes: bundle.dataCoverageNotes,
      evidenceItems: bundle.evidenceItems,
      explanation: validatedExplanation,
      telemetry: {
        inputTokens: llmResult.telemetry.inputTokens,
        outputTokens: llmResult.telemetry.outputTokens,
        totalTokens: llmResult.telemetry.totalTokens,
        costMicrodollars: llmResult.telemetry.estimatedMicrodollars,
        latencyMs: llmResult.telemetry.latencyMs,
        cacheHit: false,
      },
    };

    if (useSharedRedisCache) {
      await setCachedExplain(upstash.redis, cacheKey, responsePayload).catch((cacheErr) => {
        logEvent("warn", "api_explain_cache_write_failed", {
          requestId,
          error: cacheErr,
        });
      });
    }

    logEvent("info", "api_explain_completed", {
      requestId,
      repoKey: bundle.repoKey,
      resolvedCommitSha: bundle.resolvedCommitSha,
      mode,
      modelId: llmAdapter.config.modelId,
      fallbackUsed: validatedExplanation.fallbackUsed,
      droppedItemsCount: validatedExplanation.droppedItemsCount,
      costMicrodollars: llmResult.telemetry.estimatedMicrodollars,
      latencyMs: llmResult.telemetry.latencyMs,
    });

    return sendApiJson(res, 200, {
      ok: true,
      requestId,
      data: responsePayload,
    });
  };
}

export default createExplainHandler();
