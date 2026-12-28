import type { IncomingMessage, ServerResponse } from "node:http";
import {
  FixOpenPrRequestSchema,
  FixSuggestRequestSchema,
  FixSyncRequestSchema,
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
import { OAuthTokenCryptoConfigError } from "../src/lib/auth/oauthTokenCrypto.ts";
import { isSessionSecretConfigured, verifyCsrfHeader } from "../src/lib/auth/session.ts";
import { getDatabaseClient, isDatabaseConfigured } from "../src/lib/db/client.ts";
import { createDrizzlePhase4Store, type Phase4Store } from "../src/lib/db/repositories.ts";
import { InvalidRepoUrlError } from "../src/lib/evidence/builder.ts";
import { FixGenerationError } from "../src/lib/fixes/fixGenerator.ts";
import {
  FixAuthError,
  listFixStatusAction,
  openFixPullRequestAction,
  suggestFixAction,
  syncFixStatusAction,
} from "../src/lib/fixes/fixService.ts";
import { GitHubWriteApiError } from "../src/lib/fixes/githubPrWriter.ts";
import {
  createGitHubAppAdapter,
  GitHubAppConfigError,
  InstallationAccessError,
  type GitHubAppAdapter,
} from "../src/lib/githubApp/appAuth.ts";
import {
  createUpstashProtection,
  type RateLimiterLike,
} from "../src/lib/protection/redisProtection.ts";
import type { scanDependenciesWithOsv } from "../src/services/osvApi.js";

function getQueryParams(
  req: IncomingMessage & { query?: Record<string, string | string[]> }
): URLSearchParams {
  const params = new URLSearchParams();
  if (req.url && req.url.includes("?")) {
    try {
      const parsed = new URL(req.url, "http://localhost");
      parsed.searchParams.forEach((v, k) => params.set(k, v));
    } catch {
      // ignore malformed URL
    }
  }
  if (req.query) {
    for (const [k, v] of Object.entries(req.query)) {
      if (typeof v === "string") params.set(k, v);
      else if (Array.isArray(v) && typeof v[0] === "string") params.set(k, v[0]);
    }
  }
  return params;
}

export interface FixesHandlerDeps {
  env?: Record<string, string | undefined>;
  store?: Phase4Store | null;
  appAdapter?: GitHubAppAdapter;
  ratelimit?: RateLimiterLike | null;
  fetchFn?: typeof globalThis.fetch;
  scanOsvFn?: typeof scanDependenciesWithOsv;
  nowFn?: () => number;
}

export function createFixesHandler(deps: FixesHandlerDeps = {}) {
  return async function fixesHandler(
    req: IncomingMessage & { body?: unknown; query?: Record<string, string | string[]> },
    res: ServerResponse
  ) {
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
        "Postgres database must be configured for Phase 7 fix suggestions."
      );
    }
    if (!isSessionSecretConfigured(env)) {
      return sendApiError(
        res,
        503,
        requestId,
        "session_secret_unconfigured",
        "SESSION_SECRET must be configured on the server."
      );
    }

    const appAdapter = deps.appAdapter || createGitHubAppAdapter(env);
    if (!appAdapter.isConfigured()) {
      return sendApiError(
        res,
        503,
        requestId,
        "github_app_unconfigured",
        "GitHub App credentials must be configured for fix suggestions."
      );
    }

    // Fail-closed rate limiting across all protected fix endpoints
    const upstash =
      deps.ratelimit !== undefined
        ? deps.ratelimit
          ? { ratelimit: deps.ratelimit }
          : null
        : createUpstashProtection(env);

    if (!upstash) {
      logEvent("error", "api_fixes_redis_unconfigured", { requestId });
      return sendApiError(
        res,
        503,
        requestId,
        "protection_unconfigured",
        "Redis rate-limit protection must be configured before accessing fix endpoints."
      );
    }

    const ipHash = hashClientIp(extractClientIp(req));
    let rl: { success?: boolean } | null = null;
    try {
      rl = await upstash.ratelimit.limit(`fixes:${ipHash}`);
    } catch (rlErr) {
      logEvent("error", "api_fixes_ratelimit_unavailable", {
        requestId,
        errorName: rlErr instanceof Error ? rlErr.name : "UnknownError",
      });
      return sendApiError(
        res,
        503,
        requestId,
        "protection_unavailable",
        "Rate-limit protection is temporarily unavailable. Please retry shortly."
      );
    }
    if (!rl || typeof rl.success !== "boolean") {
      logEvent("error", "api_fixes_ratelimit_invalid_response", { requestId });
      return sendApiError(
        res,
        503,
        requestId,
        "protection_unavailable",
        "Rate-limit protection is temporarily unavailable. Please retry shortly."
      );
    }
    if (!rl.success) {
      return sendApiError(
        res,
        429,
        requestId,
        "rate_limit_exceeded",
        "Too many fix suggestion requests. Please retry shortly."
      );
    }

    const params = getQueryParams(req);
    const action = (params.get("action") || "status").trim().toLowerCase();

    const serviceDeps = {
      env,
      store,
      appAdapter,
      fetchFn: deps.fetchFn,
      scanOsvFn: deps.scanOsvFn,
      nowMs,
    };

    try {
      if (req.method === "GET" && action === "status") {
        const repoUrl = (params.get("repoUrl") || "").trim();
        const owner = (params.get("owner") || "").trim();
        const repo = (params.get("repo") || "").trim();
        const resolvedUrl =
          repoUrl || (owner && repo ? `https://github.com/${owner}/${repo}` : "");
        if (!resolvedUrl) {
          return sendApiError(
            res,
            400,
            requestId,
            "invalid_request",
            "repoUrl (or owner and repo) query parameter is required."
          );
        }
        const data = await listFixStatusAction(req, resolvedUrl, serviceDeps);
        return sendApiJson(res, 200, { ok: true, requestId, data });
      }

      if (req.method === "POST") {
        if (!verifyCsrfHeader(req)) {
          return sendApiError(
            res,
            403,
            requestId,
            "csrf_token_invalid",
            "Missing or invalid CSRF verification token."
          );
        }

        const bodyRes = await readJsonBody(req, 32_768);
        if (!bodyRes.ok) {
          return sendApiError(res, bodyRes.status, requestId, bodyRes.code, bodyRes.message);
        }

        if (action === "suggest") {
          const parsed = FixSuggestRequestSchema.safeParse(bodyRes.data);
          if (!parsed.success) {
            return sendApiError(
              res,
              400,
              requestId,
              "invalid_request",
              parsed.error.issues[0]?.message || "Invalid fix suggestion request.",
              { issues: parsed.error.issues.map((i) => i.message) }
            );
          }
          const data = await suggestFixAction(req, parsed.data, serviceDeps);
          logEvent("info", "api_fix_suggested", {
            requestId,
            findingKind: parsed.data.findingKind,
            action: data.action,
            canOpenPr: data.canOpenPr,
          });
          return sendApiJson(res, 200, { ok: true, requestId, data });
        }

        if (action === "pr") {
          const parsed = FixOpenPrRequestSchema.safeParse(bodyRes.data);
          if (!parsed.success) {
            return sendApiError(
              res,
              400,
              requestId,
              "invalid_request",
              parsed.error.issues[0]?.message || "Invalid open-PR confirmation request.",
              { issues: parsed.error.issues.map((i) => i.message) }
            );
          }
          const data = await openFixPullRequestAction(req, parsed.data, serviceDeps);
          logEvent("info", "api_fix_pr_result", {
            requestId,
            suggestionId: parsed.data.suggestionId,
            created: data.created,
            prNumber: data.suggestion.prNumber,
          });
          return sendApiJson(res, data.created ? 201 : 200, { ok: true, requestId, data });
        }

        if (action === "sync") {
          const parsed = FixSyncRequestSchema.safeParse(bodyRes.data);
          if (!parsed.success) {
            return sendApiError(
              res,
              400,
              requestId,
              "invalid_request",
              parsed.error.issues[0]?.message || "Invalid fix sync request."
            );
          }
          const data = await syncFixStatusAction(req, parsed.data, serviceDeps);
          return sendApiJson(res, 200, { ok: true, requestId, data });
        }
      }

      return sendApiError(
        res,
        405,
        requestId,
        "method_not_allowed",
        "Unsupported fix endpoint action or HTTP method."
      );
    } catch (err) {
      if (
        err instanceof FixAuthError ||
        err instanceof FixGenerationError ||
        err instanceof GitHubWriteApiError ||
        err instanceof InstallationAccessError ||
        err instanceof OAuthTokenCryptoConfigError ||
        err instanceof GitHubAppConfigError ||
        err instanceof InvalidRepoUrlError
      ) {
        return sendApiError(res, err.status, requestId, err.code, err.message);
      }
      logEvent("error", "api_fixes_unexpected_error", { requestId, error: err });
      return sendApiError(
        res,
        500,
        requestId,
        "fixes_failed",
        "Fix suggestion request failed unexpectedly."
      );
    }
  };
}

export default createFixesHandler();
