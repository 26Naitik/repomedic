import type { IncomingMessage, ServerResponse } from "node:http";
import { GHError } from "../src/services/githubApi.js";
import { INDEX_ANALYZER_VERSION, IndexRequestSchema } from "../src/lib/api/contracts.ts";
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
  InvalidRepoUrlError,
  PrivateRepoForbiddenError,
} from "../src/lib/evidence/builder.ts";
import {
  createGitHubAppAdapter,
  InstallationAccessError,
  type GitHubAppAdapter,
} from "../src/lib/githubApp/appAuth.ts";
import {
  IndexConflictError,
  RedisProtectionUnavailableError,
  runStaticCodeIndexWithSymbols,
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
  store?: Phase4Store | null;
  appAdapter?: GitHubAppAdapter;
  authorizeRepoAccessFn?: typeof authorizeRepoAccess;
  fetchFn?: typeof globalThis.fetch;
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

    const { repoUrl, commitSha, bypassCache } = parsedReq.data;

    let store: Phase4Store | null = deps.store ?? null;
    if (!store && isDatabaseConfigured(env)) {
      const db = getDatabaseClient(env);
      if (db) store = createDrizzlePhase4Store(db);
    }
    const appAdapter = deps.appAdapter || createGitHubAppAdapter(env);

    try {
      let accessDecision: RepoAccessDecision | null = null;
      const hasCustomMock = Boolean(deps.indexDeps?.resolveRepoTargetFn);
      const shouldAuthorize = Boolean(
        deps.authorizeRepoAccessFn || readSessionCookie(req, env, nowMs) || !hasCustomMock
      );

      if (shouldAuthorize) {
        const authorizeFn = deps.authorizeRepoAccessFn || authorizeRepoAccess;
        accessDecision = await authorizeFn({
          req,
          repoUrl,
          requiresAi: false,
          store,
          appAdapter,
          env,
          fetchFn: deps.fetchFn,
          signal: abortController.signal,
        });
      }

      const { index: indexResult, allSymbols, resolvedTarget } = await runStaticCodeIndexWithSymbols(
        repoUrl,
        {
          commitSha,
          bypassCache,
          githubToken: accessDecision ? accessDecision.githubToken : env.GITHUB_SERVER_TOKEN || null,
          allowPrivateAuthorized: Boolean(accessDecision?.isPrivate && accessDecision.user),
          allowSharedRedisCache: accessDecision ? accessDecision.allowSharedRedisCache : true,
          lockTenantScope: accessDecision?.user?.id || null,
          env,
          redis: upstash.redis,
          parseBudgetMs: deps.parseBudgetMs,
          limits: deps.limits,
          signal: abortController.signal,
          nowMs,
          deps: deps.indexDeps,
        }
      );

      // Persist full searchable symbol catalog + findings to Neon Postgres when configured
      if (store && (allSymbols.length > 0 || !indexResult.cached)) {
        try {
          const repoRecord = await store.upsertRepository({
            githubRepoId: accessDecision?.githubRepoId ?? null,
            owner: resolvedTarget.owner,
            name: resolvedTarget.repo,
            isPrivate: Boolean(accessDecision?.isPrivate || resolvedTarget.isPrivate),
            defaultBranch: resolvedTarget.defaultBranch,
          });
          const acquired = await store.acquireOrReuseAnalysisRun({
            repositoryId: repoRecord.id,
            commitSha: indexResult.resolvedCommitSha || resolvedTarget.defaultBranch || "head",
            scoringVersion: "v2.0",
            analyzerVersion: INDEX_ANALYZER_VERSION,
            isPrivate: Boolean(accessDecision?.isPrivate || resolvedTarget.isPrivate),
            triggeredByUserId: accessDecision?.user?.id ?? null,
            bypassCache,
            nowMs,
          });
          if (acquired.action === "acquired") {
            await store.finalizeAnalysisRun({
              runId: acquired.run.id,
              status: indexResult.partial ? "partial" : "completed",
              metricsJson: indexResult.codeMetrics as unknown as Record<string, unknown>,
              partialReasons: indexResult.partialReasons,
              symbols: allSymbols,
              findingsList: indexResult.findings,
              nowMs,
            });
          }
        } catch (dbErr) {
          logEvent("warn", "api_index_db_persist_failed", { requestId, error: dbErr });
        }
      }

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
      if (
        err instanceof InvalidRepoUrlError ||
        err instanceof PrivateRepoForbiddenError ||
        err instanceof AuthRequiredError ||
        err instanceof AiConsentForbiddenError ||
        err instanceof InstallationAccessError
      ) {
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
