import type { IncomingMessage, ServerResponse } from "node:http";
import { GHError } from "../src/services/githubApi.js";
import { AskRequestSchema } from "../src/lib/api/contracts.ts";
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
  AskSessionAuthError,
  AskSessionCapError,
  DailyBudgetExceededError,
  runAskRepoMedic,
} from "../src/lib/ask/askService.ts";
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
  InvalidRepoUrlError,
  PrivateRepoForbiddenError,
} from "../src/lib/evidence/builder.ts";
import {
  createGitHubAppAdapter,
  InstallationAccessError,
  type GitHubAppAdapter,
} from "../src/lib/githubApp/appAuth.ts";
import {
  LlmConfigError,
  LlmProviderError,
  type LlmAdapter,
} from "../src/lib/llm/adapter.ts";
import {
  createUpstashProtection,
  isKillSwitchEnabled,
  type RateLimiterLike,
  type RedisLike,
} from "../src/lib/protection/redisProtection.ts";
import type { ResolvedPublicRepoTarget } from "../src/lib/index/indexService.ts";

export interface AskHandlerDeps {
  env?: Record<string, string | undefined>;
  redis?: RedisLike;
  ratelimit?: RateLimiterLike;
  store?: Phase4Store | null;
  appAdapter?: GitHubAppAdapter;
  authorizeRepoAccessFn?: typeof authorizeRepoAccess;
  resolveRepoTargetFn?: (
    owner: string,
    repo: string,
    opts: { githubToken?: string | null; allowPrivate?: boolean; signal?: AbortSignal; requestedSha?: string }
  ) => Promise<ResolvedPublicRepoTarget>;
  fetchFn?: typeof fetch;
  createLlmAdapterFn?: (mode: "fast" | "reasoning") => LlmAdapter;
  nowFn?: () => number;
}

export function createAskHandler(deps: AskHandlerDeps = {}) {
  return async function askHandler(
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

    if (isKillSwitchEnabled(env)) {
      logEvent("warn", "api_ask_kill_switch", { requestId });
      return sendApiError(
        res,
        503,
        requestId,
        "llm_kill_switch_active",
        "Ask RepoMedic AI is temporarily disabled via LLM_KILL_SWITCH."
      );
    }

    const bodyResult = await readJsonBody(req, 65_536);
    if (!bodyResult.ok) {
      return sendApiError(res, bodyResult.status, requestId, bodyResult.code, bodyResult.message);
    }

    const parsedReq = AskRequestSchema.safeParse(bodyResult.data);
    if (!parsedReq.success) {
      return sendApiError(
        res,
        400,
        requestId,
        "invalid_request",
        parsedReq.error.issues[0]?.message || "Invalid Ask request payload.",
        { issues: parsedReq.error.issues.map((i) => i.message) }
      );
    }

    const upstash =
      deps.redis && deps.ratelimit
        ? { redis: deps.redis, ratelimit: deps.ratelimit }
        : createUpstashProtection(env);

    if (!upstash) {
      logEvent("error", "api_ask_redis_unconfigured", { requestId });
      return sendApiError(
        res,
        503,
        requestId,
        "protection_unconfigured",
        "Redis cache and rate-limit protection must be configured before using Ask RepoMedic."
      );
    }

    const ipHash = hashClientIp(extractClientIp(req));
    let rlResult;
    try {
      rlResult = await upstash.ratelimit.limit(`ask:${ipHash}`);
    } catch (rlErr) {
      logEvent("error", "api_ask_ratelimit_unavailable", { requestId, error: rlErr });
      return sendApiError(
        res,
        503,
        requestId,
        "protection_unavailable",
        "Rate-limit protection service is temporarily unavailable."
      );
    }

    if (!rlResult.success) {
      res.setHeader(
        "Retry-After",
        String(Math.max(1, Math.ceil((rlResult.reset - nowMs) / 1000)))
      );
      return sendApiError(
        res,
        429,
        requestId,
        "rate_limit_exceeded",
        "Too many Ask requests from this client. Please retry shortly."
      );
    }

    if (readSessionCookie(req, env, nowMs) && !verifyCsrfHeader(req)) {
      return sendApiError(
        res,
        403,
        requestId,
        "csrf_token_invalid",
        "Missing or invalid CSRF verification token."
      );
    }

    const abortController = new AbortController();
    res.on?.("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    let store: Phase4Store | null = deps.store ?? null;
    if (!store && isDatabaseConfigured(env)) {
      const db = getDatabaseClient(env);
      if (db) store = createDrizzlePhase4Store(db);
    }
    const appAdapter = deps.appAdapter || createGitHubAppAdapter(env);

    try {
      let accessDecision: RepoAccessDecision | null = null;
      const hasCustomMock = Boolean(deps.resolveRepoTargetFn);
      const shouldAuthorize = Boolean(
        deps.authorizeRepoAccessFn || readSessionCookie(req, env, nowMs) || !hasCustomMock
      );

      if (shouldAuthorize) {
        const authorizeFn = deps.authorizeRepoAccessFn || authorizeRepoAccess;
        accessDecision = await authorizeFn({
          req,
          repoUrl: parsedReq.data.repoUrl,
          requiresAi: true,
          store,
          appAdapter,
          env,
          fetchFn: deps.fetchFn,
          signal: abortController.signal,
        });
      }

      const result = await runAskRepoMedic(parsedReq.data, {
        env,
        redis: upstash.redis,
        store,
        accessDecision,
        ipHash,
        resolveRepoTargetFn: deps.resolveRepoTargetFn,
        fetchFn: deps.fetchFn,
        createLlmAdapterFn: deps.createLlmAdapterFn,
        nowFn: deps.nowFn,
        signal: abortController.signal,
      });

      logEvent("info", "api_ask_completed", {
        requestId,
        sessionId: result.sessionId,
        turnCount: result.turnCount,
        toolCallsUsed: result.toolCallsUsed,
        citationsCount: result.citations.length,
        droppedCitationsCount: result.droppedCitationsCount,
        insufficientEvidence: result.insufficientEvidence,
      });

      return sendApiJson(res, 200, {
        ok: true,
        requestId,
        data: result,
      });
    } catch (err) {
      if (
        err instanceof InvalidRepoUrlError ||
        err instanceof PrivateRepoForbiddenError ||
        err instanceof AuthRequiredError ||
        err instanceof AiConsentForbiddenError ||
        err instanceof InstallationAccessError ||
        err instanceof AskSessionAuthError ||
        err instanceof AskSessionCapError ||
        err instanceof DailyBudgetExceededError ||
        err instanceof LlmConfigError ||
        err instanceof LlmProviderError
      ) {
        logEvent("warn", "api_ask_rejected", { requestId, code: err.code, status: err.status });
        return sendApiError(res, err.status, requestId, err.code, err.message);
      }

      if (err instanceof GHError) {
        const mappedStatus =
          err.status === 404 ? 404 : err.status === 403 || err.status === 429 ? 429 : 502;
        return sendApiError(res, mappedStatus, requestId, `github_${err.code}`, err.message);
      }

      logEvent("error", "api_ask_unexpected_error", { requestId, error: err });
      return sendApiError(
        res,
        500,
        requestId,
        "ask_failed",
        "Ask RepoMedic failed unexpectedly."
      );
    }
  };
}

export default createAskHandler();
