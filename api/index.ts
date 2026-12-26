import type { IncomingMessage, ServerResponse } from "node:http";
import { GHError } from "../src/services/githubApi.js";
import { IndexRequestSchema } from "../src/lib/api/contracts.ts";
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
  InvalidRepoUrlError,
  PrivateRepoForbiddenError,
} from "../src/lib/evidence/builder.ts";
import {
  IndexConflictError,
  RedisProtectionUnavailableError,
  runStaticCodeIndex,
  type BuildStaticIndexDeps,
} from "../src/lib/index/indexService.ts";
import { TarballFetchError, type TarballLimits } from "../src/lib/index/tarballFetcher.ts";
import {
  createUpstashProtection,
  type RateLimiterLike,
  type RedisLike,
} from "../src/lib/protection/redisProtection.ts";

export interface IndexHandlerDeps {
  env?: Record<string, string | undefined>;
  redis?: RedisLike;
  ratelimit?: RateLimiterLike;
  indexDeps?: BuildStaticIndexDeps;
  parseBudgetMs?: number;
  limits?: Partial<TarballLimits>;
  nowFn?: () => number;
}

export function createIndexHandler(deps: IndexHandlerDeps = {}) {
  return async function indexHandler(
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

    const bodyResult = await readJsonBody(req, 16_384);
    if (!bodyResult.ok) {
      return sendApiError(res, bodyResult.status, requestId, bodyResult.code, bodyResult.message);
    }

    const parsedReq = IndexRequestSchema.safeParse(bodyResult.data);
    if (!parsedReq.success) {
      return sendApiError(
        res,
        400,
        requestId,
        "invalid_request",
        parsedReq.error.issues[0]?.message || "Invalid code index request payload.",
        { issues: parsedReq.error.issues.map((i) => i.message) }
      );
    }

    const upstash =
      deps.redis && deps.ratelimit
        ? { redis: deps.redis, ratelimit: deps.ratelimit }
        : createUpstashProtection(env);

    if (!upstash) {
      logEvent("error", "api_index_redis_unconfigured", { requestId });
      return sendApiError(
        res,
        503,
        requestId,
        "protection_unconfigured",
        "Redis cache and rate-limit protection must be configured before indexing repositories."
      );
    }

    const ipHash = hashClientIp(extractClientIp(req));
    let rlResult;
    try {
      rlResult = await upstash.ratelimit.limit(`index:${ipHash}`);
    } catch (rlErr) {
      logEvent("error", "api_index_ratelimit_unavailable", { requestId, error: rlErr });
      return sendApiError(
        res,
        503,
        requestId,
        "protection_unavailable",
        "Rate-limit protection service is temporarily unavailable."
      );
    }

    if (!rlResult.success) {
      logEvent("warn", "api_index_rate_limited", {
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
        "Too many code indexing requests from this client. Please retry shortly."
      );
    }

    const abortController = new AbortController();
    res.on?.("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const { repoUrl, commitSha, bypassCache } = parsedReq.data;

    try {
      const indexResult = await runStaticCodeIndex(repoUrl, {
        commitSha,
        bypassCache,
        githubToken: env.GITHUB_SERVER_TOKEN || null,
        env,
        redis: upstash.redis,
        parseBudgetMs: deps.parseBudgetMs,
        limits: deps.limits,
        signal: abortController.signal,
        nowMs,
        deps: deps.indexDeps,
      });

      logEvent("info", "api_index_completed", {
        requestId,
        repoKey: indexResult.repoKey,
        resolvedCommitSha: indexResult.resolvedCommitSha,
        cached: indexResult.cached,
        partial: indexResult.partial,
        indexedFilesCount: indexResult.stats.indexedFilesCount,
        importEdgesCount: indexResult.stats.importEdgesCount,
        credentialRuleHitsCount: indexResult.stats.secretFindingsCount,
        sinkFindingsCount: indexResult.stats.sinkFindingsCount,
        totalMs: indexResult.telemetry.totalMs,
      });

      return sendApiJson(res, 200, {
        ok: true,
        requestId,
        data: indexResult,
      });
    } catch (err) {
      if (err instanceof InvalidRepoUrlError || err instanceof PrivateRepoForbiddenError) {
        logEvent("warn", "api_index_repo_rejected", { requestId, code: err.code });
        return sendApiError(res, err.status, requestId, err.code, err.message);
      }
      if (err instanceof RedisProtectionUnavailableError) {
        logEvent("error", "api_index_redis_runtime_unavailable", {
          requestId,
          code: err.code,
        });
        return sendApiError(res, err.status, requestId, err.code, err.message);
      }
      if (err instanceof IndexConflictError) {
        return sendApiError(res, err.status, requestId, err.code, err.message);
      }
      if (err instanceof TarballFetchError) {
        logEvent("warn", "api_index_tarball_error", {
          requestId,
          code: err.code,
          status: err.status,
        });
        return sendApiError(res, err.status, requestId, err.code, err.message);
      }
      if (err instanceof GHError) {
        const mappedStatus =
          err.status === 404 ? 404 : err.status === 403 || err.status === 429 ? 429 : 502;
        return sendApiError(res, mappedStatus, requestId, `github_${err.code}`, err.message);
      }

      logEvent("error", "api_index_unexpected_error", { requestId, error: err });
      return sendApiError(
        res,
        500,
        requestId,
        "index_failed",
        "Repository code indexing failed unexpectedly."
      );
    }
  };
}

export default createIndexHandler();
