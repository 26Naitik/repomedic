import type { IncomingMessage, ServerResponse } from "node:http";
import {
  applySecurityAndCorsHeaders,
  generateRequestId,
  logEvent,
  sendApiError,
  sendApiJson,
  verifyUsageAdminToken,
} from "../src/lib/api/http.ts";
import {
  createUpstashProtection,
  getDailyUsageReport,
  getUtcDateKey,
  isKillSwitchEnabled,
  parseDailyBudgetUsd,
  type RedisLike,
} from "../src/lib/protection/redisProtection.ts";

export interface UsageHandlerDeps {
  env?: Record<string, string | undefined>;
  redis?: RedisLike;
  nowFn?: () => number;
}

const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function parseRequestedDateKey(
  req: IncomingMessage & { query?: Record<string, string | string[]> },
  nowMs: number
): string | null {
  let rawDate: string | undefined;
  if (req.query && typeof req.query.date === "string") {
    rawDate = req.query.date;
  } else if (req.url && req.url.includes("?")) {
    try {
      const urlObj = new URL(req.url, "http://localhost");
      rawDate = urlObj.searchParams.get("date") || undefined;
    } catch {
      rawDate = undefined;
    }
  }
  if (!rawDate) return getUtcDateKey(nowMs);
  const trimmed = rawDate.trim();
  return DATE_KEY_REGEX.test(trimmed) ? trimmed : null;
}

export function createUsageHandler(deps: UsageHandlerDeps = {}) {
  return async function usageHandler(
    req: IncomingMessage & { query?: Record<string, string | string[]> },
    res: ServerResponse
  ) {
    const env = deps.env || process.env;
    const nowMs = deps.nowFn ? deps.nowFn() : Date.now();
    const requestId = generateRequestId();
    const cors = applySecurityAndCorsHeaders(req, res, "GET, OPTIONS", env);

    if (!cors.allowed) {
      return sendApiError(res, 403, requestId, "cors_origin_denied", "Origin not allowed.");
    }
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method !== "GET") {
      return sendApiError(res, 405, requestId, "method_not_allowed", "Only GET is supported.");
    }

    // Fail closed unless valid USAGE_ADMIN_TOKEN matches via constant-time compare
    const auth = verifyUsageAdminToken(req, env);
    if (!auth.authorized) {
      logEvent("warn", "api_usage_unauthorized", {
        requestId,
        code: auth.code,
      });
      return sendApiError(res, auth.status, requestId, auth.code, auth.message);
    }

    const dateKey = parseRequestedDateKey(req, nowMs);
    if (!dateKey) {
      return sendApiError(
        res,
        400,
        requestId,
        "invalid_date",
        "Query parameter date must match YYYY-MM-DD."
      );
    }

    const redis = deps.redis || createUpstashProtection(env)?.redis;
    if (!redis) {
      return sendApiError(
        res,
        503,
        requestId,
        "redis_unconfigured",
        "Usage ledger unavailable because Redis protection is not configured."
      );
    }

    const dailyBudgetUsd = parseDailyBudgetUsd(env);
    let report;
    try {
      report = await getDailyUsageReport(redis, { dateKey, dailyBudgetUsd });
    } catch (redisErr) {
      logEvent("error", "api_usage_redis_unavailable", {
        requestId,
        dateKey,
        error: redisErr,
      });
      return sendApiError(
        res,
        503,
        requestId,
        "redis_unavailable",
        "Unable to read usage ledger from Redis right now."
      );
    }

    if (report.alertTriggered80Pct) {
      logEvent("warn", "llm_budget_alert_80pct", {
        requestId,
        date: report.date,
        utilizationPct: report.utilizationPct,
        spentUsd: report.spentUsd,
        dailyBudgetUsd: report.dailyBudgetUsd,
      });
    }

    return sendApiJson(res, 200, {
      ok: true,
      requestId,
      data: {
        ...report,
        killSwitchActive: isKillSwitchEnabled(env),
      },
    });
  };
}

export default createUsageHandler();
