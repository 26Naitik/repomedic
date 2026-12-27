import type { IncomingMessage, ServerResponse } from "node:http";
import {
  applySecurityAndCorsHeaders,
  generateRequestId,
  logEvent,
  sendApiError,
  sendApiJson,
} from "../src/lib/api/http.ts";
import {
  CronLockError,
  runScheduledRescanTick,
  verifyCronSecret,
} from "../src/lib/cron/cronService.ts";
import { getDatabaseClient, isDatabaseConfigured } from "../src/lib/db/client.ts";
import { createDrizzlePhase4Store, type Phase4Store } from "../src/lib/db/repositories.ts";
import type { BuildServerEvidenceDeps } from "../src/lib/evidence/builder.ts";
import type { PrReviewRunnerDeps } from "../src/lib/prReview/diffAnalyzer.ts";
import {
  createGitHubAppAdapter,
  type GitHubAppAdapter,
} from "../src/lib/githubApp/appAuth.ts";
import {
  createUpstashProtection,
  type RedisLike,
} from "../src/lib/protection/redisProtection.ts";

export interface CronHandlerDeps {
  env?: Record<string, string | undefined>;
  store?: Phase4Store | null;
  appAdapter?: GitHubAppAdapter;
  redis?: RedisLike | null;
  lockTtlSeconds?: number;
  evidenceDeps?: BuildServerEvidenceDeps;
  fetchFn?: typeof globalThis.fetch;
  scanOsvFn?: PrReviewRunnerDeps["scanOsvFn"];
  publishFn?: PrReviewRunnerDeps["publishFn"];
  nowFn?: () => number;
  maxRepos?: number;
}

export function createCronHandler(deps: CronHandlerDeps = {}) {
  return async function cronHandler(req: IncomingMessage, res: ServerResponse) {
    const env = deps.env || process.env;
    const nowMs = deps.nowFn ? deps.nowFn() : Date.now();
    const requestId = generateRequestId();
    const cors = applySecurityAndCorsHeaders(req, res, "GET, POST, OPTIONS", env);

    if (!cors.allowed) {
      return sendApiError(res, 403, requestId, "cors_origin_denied", "Origin not allowed.");
    }
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method !== "GET" && req.method !== "POST") {
      return sendApiError(
        res,
        405,
        requestId,
        "method_not_allowed",
        "Only GET or POST is supported."
      );
    }

    const auth = verifyCronSecret(req, env);
    if (!auth.authorized) {
      logEvent("warn", "api_cron_unauthorized", { requestId, code: auth.code });
      return sendApiError(res, auth.status, requestId, auth.code, auth.message);
    }

    let store: Phase4Store | null = deps.store ?? null;
    if (!store && isDatabaseConfigured(env)) {
      const db = getDatabaseClient(env);
      if (db) store = createDrizzlePhase4Store(db);
    }
    if (!store) {
      return sendApiError(
        res,
        503,
        requestId,
        "database_unconfigured",
        "Postgres database must be configured for scheduled rescans."
      );
    }

    const appAdapter = deps.appAdapter || createGitHubAppAdapter(env);
    const upstash =
      deps.redis !== undefined
        ? deps.redis
          ? { redis: deps.redis }
          : null
        : createUpstashProtection(env);

    if (!upstash?.redis) {
      logEvent("error", "api_cron_redis_unconfigured", { requestId });
      return sendApiError(
        res,
        503,
        requestId,
        "protection_unconfigured",
        "Redis distributed lock protection must be configured before running scheduled cron rescans."
      );
    }

    try {
      const summary = await runScheduledRescanTick({
        env,
        store,
        appAdapter,
        redis: upstash.redis,
        lockTtlSeconds: deps.lockTtlSeconds,
        evidenceDeps: deps.evidenceDeps,
        fetchFn: deps.fetchFn,
        scanOsvFn: deps.scanOsvFn,
        publishFn: deps.publishFn,
        nowMs,
        maxRepos: deps.maxRepos,
      });

      logEvent("info", "api_cron_tick_completed", {
        requestId,
        processed: summary.processed,
        succeeded: summary.succeeded,
        skippedUnauthorized: summary.skippedUnauthorized,
        stoppedByBudget: summary.stoppedByBudget,
        skippedByLock: summary.skippedByLock,
      });

      return sendApiJson(res, 200, {
        ok: true,
        requestId,
        data: summary,
      });
    } catch (err) {
      if (err instanceof CronLockError) {
        logEvent("error", "api_cron_redis_unavailable", {
          requestId,
          code: err.code,
        });
        return sendApiError(res, err.status, requestId, err.code, err.message);
      }
      logEvent("error", "api_cron_unexpected_error", { requestId, error: err });
      return sendApiError(res, 500, requestId, "cron_failed", "Scheduled rescan tick failed.");
    }
  };
}

export default createCronHandler();
