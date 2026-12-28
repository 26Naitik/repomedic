import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ConsentUpdateSchema } from "../src/lib/api/contracts.ts";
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
  clearAuthCookies,
  clearOAuthStateCookie,
  generateOpaqueToken,
  hashOpaqueToken,
  isSessionSecretConfigured,
  OAUTH_STATE_TTL_SECONDS,
  readAndVerifyOAuthStateCookie,
  readSessionCookie,
  SESSION_TTL_SECONDS,
  SessionConfigError,
  setAuthCookies,
  setOAuthStateCookie,
  verifyCsrfHeader,
} from "../src/lib/auth/session.ts";
import {
  encryptOAuthAccessToken,
  isOAuthTokenEncryptionConfigured,
} from "../src/lib/auth/oauthTokenCrypto.ts";
import { getDatabaseClient, isDatabaseConfigured } from "../src/lib/db/client.ts";
import { createDrizzlePhase4Store, type Phase4Store } from "../src/lib/db/repositories.ts";
import {
  createGitHubAppAdapter,
  GitHubAppConfigError,
  type GitHubAppAdapter,
} from "../src/lib/githubApp/appAuth.ts";
import {
  createUpstashProtection,
  type RateLimiterLike,
} from "../src/lib/protection/redisProtection.ts";

export interface AuthHandlerDeps {
  env?: Record<string, string | undefined>;
  store?: Phase4Store | null;
  appAdapter?: GitHubAppAdapter;
  ratelimit?: RateLimiterLike | null;
  nowFn?: () => number;
}

function getQueryParams(req: IncomingMessage & { query?: Record<string, string | string[]> }): URLSearchParams {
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

function sanitizeSafeReturnTo(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) {
    return "/";
  }
  return raw.slice(0, 256);
}

export function createAuthHandler(deps: AuthHandlerDeps = {}) {
  return async function authHandler(
    req: IncomingMessage & { body?: unknown; query?: Record<string, string | string[]> },
    res: ServerResponse
  ) {
    const env = deps.env || process.env;
    const nowMs = deps.nowFn ? deps.nowFn() : Date.now();
    const requestId = generateRequestId();
    const cors = applySecurityAndCorsHeaders(req, res, "GET, POST, DELETE, OPTIONS", env);

    if (!cors.allowed) {
      return sendApiError(res, 403, requestId, "cors_origin_denied", "Origin not allowed.");
    }
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    const params = getQueryParams(req);
    const action = (params.get("action") || "session").trim().toLowerCase();

    const appAdapter = deps.appAdapter || createGitHubAppAdapter(env);
    let store: Phase4Store | null = deps.store ?? null;
    if (!store && isDatabaseConfigured(env)) {
      const db = getDatabaseClient(env);
      if (db) store = createDrizzlePhase4Store(db);
    }

    const upstash =
      deps.ratelimit !== undefined
        ? deps.ratelimit
          ? { ratelimit: deps.ratelimit }
          : null
        : createUpstashProtection(env);

    const isUnconfiguredPublicSessionProbe =
      req.method === "GET" &&
      action === "session" &&
      (!store || !isSessionSecretConfigured(env));

    if (!upstash && !isUnconfiguredPublicSessionProbe) {
      logEvent("error", "api_auth_redis_unconfigured", { requestId, action });
      return sendApiError(
        res,
        503,
        requestId,
        "protection_unconfigured",
        "Redis rate-limit protection must be configured for authentication endpoints."
      );
    }

    if (upstash) {
      const ipHash = hashClientIp(extractClientIp(req));
      let rl: { success?: boolean } | null = null;
      try {
        rl = await upstash.ratelimit.limit(`auth:${ipHash}`);
      } catch (rlErr) {
        logEvent("error", "api_auth_ratelimit_unavailable", {
          requestId,
          action,
          errorName: rlErr instanceof Error ? rlErr.name : "RateLimitError",
        });
        return sendApiError(
          res,
          503,
          requestId,
          "protection_unavailable",
          "Rate-limit protection service is temporarily unavailable."
        );
      }
      if (!rl || typeof rl.success !== "boolean") {
        return sendApiError(
          res,
          503,
          requestId,
          "protection_unavailable",
          "Rate-limit protection service is temporarily unavailable."
        );
      }
      if (!rl.success) {
        return sendApiError(
          res,
          429,
          requestId,
          "rate_limit_exceeded",
          "Too many authentication requests. Please retry shortly."
        );
      }
    }

    // Read session cleanly for GET /session without failing if unconfigured unless sensitive op
    if (req.method === "GET" && action === "session") {
      const configured =
        Boolean(store) && isSessionSecretConfigured(env) && appAdapter.isConfigured();
      if (!store || !isSessionSecretConfigured(env)) {
        return sendApiJson(res, 200, {
          ok: true,
          requestId,
          data: {
            authenticated: false,
            githubAppConfigured: appAdapter.isConfigured(),
            authBackendReady: configured,
            user: null,
            installations: [],
          },
        });
      }

      const cookie = readSessionCookie(req, env, nowMs);
      if (!cookie) {
        return sendApiJson(res, 200, {
          ok: true,
          requestId,
          data: {
            authenticated: false,
            githubAppConfigured: appAdapter.isConfigured(),
            authBackendReady: configured,
            user: null,
            installations: [],
          },
        });
      }

      const active = await store.getActiveUserSession(
        cookie.sid,
        hashOpaqueToken(cookie.sid),
        nowMs
      );
      if (!active) {
        clearAuthCookies(req, res, env);
        return sendApiJson(res, 200, {
          ok: true,
          requestId,
          data: {
            authenticated: false,
            githubAppConfigured: appAdapter.isConfigured(),
            authBackendReady: configured,
            user: null,
            installations: [],
          },
        });
      }

      const installs = await store.listUserInstallations(active.user.id);
      const installUrl = appAdapter.isConfigured()
        ? await appAdapter.getInstallUrl().catch(() => null)
        : null;

      return sendApiJson(res, 200, {
        ok: true,
        requestId,
        data: {
          authenticated: true,
          githubAppConfigured: appAdapter.isConfigured(),
          authBackendReady: configured,
          installUrl,
          oauthWriteReady: Boolean(
            active.session.encryptedOauthToken && isOAuthTokenEncryptionConfigured(env)
          ),
          oauthTokenEncryptionConfigured: isOAuthTokenEncryptionConfigured(env),
          user: {
            id: active.user.id,
            login: active.user.login,
            githubUserId: active.user.githubUserId,
            aiCodeConsent: active.user.aiCodeConsent,
            osvLookupConsent: active.user.osvLookupConsent,
            deterministicOnly: active.user.deterministicOnly,
          },
          installations: installs.map((entry) => ({
            installationId: entry.installation.installationId,
            accountLogin: entry.installation.accountLogin,
            accountType: entry.installation.accountType,
            permissions: entry.installation.permissionsJson || {},
            suspended: Boolean(entry.installation.suspendedAt),
            revoked: Boolean(entry.installation.revokedAt),
            repositories: entry.repositories.map((r) => ({
              owner: r.owner,
              name: r.name,
              fullName: `${r.owner}/${r.name}`,
              isPrivate: r.isPrivate,
              defaultBranch: r.defaultBranch,
            })),
          })),
        },
      });
    }

    // All remaining auth routes fail closed if DB, SESSION_SECRET, or GitHub App is missing
    if (!store) {
      return sendApiError(
        res,
        503,
        requestId,
        "database_unconfigured",
        "Database must be configured for authentication and account storage."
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

    try {
      if (req.method === "GET" && action === "login") {
        if (!appAdapter.isConfigured()) {
          throw new GitHubAppConfigError();
        }
        const state = generateOpaqueToken(24);
        const returnTo = sanitizeSafeReturnTo(params.get("returnTo"));
        setOAuthStateCookie(
          req,
          res,
          {
            state,
            returnTo,
            exp: nowMs + OAUTH_STATE_TTL_SECONDS * 1000,
          },
          env
        );
        const authUrl = appAdapter.getOAuthLoginUrl({ state });
        if (params.get("format") === "json") {
          return sendApiJson(res, 200, {
            ok: true,
            requestId,
            data: { authUrl, state },
          });
        }
        res.statusCode = 302;
        res.setHeader("Location", authUrl);
        res.end();
        return;
      }

      if (req.method === "GET" && action === "callback") {
        if (!appAdapter.isConfigured()) {
          throw new GitHubAppConfigError();
        }
        const code = (params.get("code") || "").trim();
        const state = (params.get("state") || "").trim();
        if (!code || !state) {
          return sendApiError(
            res,
            400,
            requestId,
            "oauth_missing_params",
            "Missing OAuth authorization code or state parameter."
          );
        }

        const verifiedState = readAndVerifyOAuthStateCookie(req, state, env, nowMs);
        clearOAuthStateCookie(req, res, env);
        if (!verifiedState) {
          logEvent("warn", "api_auth_oauth_state_invalid", { requestId });
          return sendApiError(
            res,
            403,
            requestId,
            "oauth_state_invalid",
            "OAuth state validation failed or expired."
          );
        }

        const identity = await appAdapter.exchangeOAuthCode(code);
        const user = await store.upsertUser({
          githubUserId: identity.githubUserId,
          login: identity.login,
        });

        // Sync authorized installations & repos using userAccessToken ephemerally (never stored!)
        const syncRes = await appAdapter.listUserInstallations(identity.userAccessToken);
        const installations = Array.isArray(syncRes) ? syncRes : syncRes.installations;
        const syncComplete = Array.isArray(syncRes) ? true : Boolean(syncRes.complete);
        await store.syncUserInstallations(user.id, installations, { complete: syncComplete });

        const sessionId = crypto.randomUUID();
        const encryptedOauthToken =
          identity.userAccessToken && isOAuthTokenEncryptionConfigured(env)
            ? encryptOAuthAccessToken(
                identity.userAccessToken,
                { userId: user.id, sessionId },
                env
              )
            : null;
        await store.createUserSession({
          id: sessionId,
          userId: user.id,
          tokenHash: hashOpaqueToken(sessionId),
          encryptedOauthToken,
          oauthTokenUpdatedAt: encryptedOauthToken ? new Date(nowMs) : null,
          expiresAt: new Date(nowMs + SESSION_TTL_SECONDS * 1000),
        });

        const csrfToken = generateOpaqueToken(24);
        setAuthCookies(
          req,
          res,
          {
            sid: sessionId,
            uid: user.id,
            exp: nowMs + SESSION_TTL_SECONDS * 1000,
          },
          csrfToken,
          env
        );

        logEvent("info", "api_auth_login_succeeded", {
          requestId,
          userId: user.id,
          installationsSynced: installations.length,
        });

        if (params.get("format") === "json") {
          return sendApiJson(res, 200, {
            ok: true,
            requestId,
            data: {
              authenticated: true,
              user: {
                id: user.id,
                login: user.login,
                aiCodeConsent: user.aiCodeConsent,
                osvLookupConsent: user.osvLookupConsent,
                deterministicOnly: user.deterministicOnly,
              },
              returnTo: verifiedState.returnTo,
            },
          });
        }

        res.statusCode = 302;
        res.setHeader("Location", verifiedState.returnTo);
        res.end();
        return;
      }

      // Mutating session endpoints require CSRF double-submit verification + active session
      if (req.method === "POST" || req.method === "DELETE") {
        if (!verifyCsrfHeader(req)) {
          return sendApiError(
            res,
            403,
            requestId,
            "csrf_token_invalid",
            "Missing or invalid CSRF verification token."
          );
        }

        const cookie = readSessionCookie(req, env, nowMs);
        if (!cookie) {
          return sendApiError(
            res,
            401,
            requestId,
            "auth_required",
            "Valid authenticated session is required."
          );
        }
        const active = await store.getActiveUserSession(
          cookie.sid,
          hashOpaqueToken(cookie.sid),
          nowMs
        );
        if (!active) {
          clearAuthCookies(req, res, env);
          return sendApiError(
            res,
            401,
            requestId,
            "session_expired",
            "Session expired or revoked."
          );
        }

        if (req.method === "POST" && action === "logout") {
          await store.revokeUserSession(active.session.id);
          clearAuthCookies(req, res, env);
          return sendApiJson(res, 200, {
            ok: true,
            requestId,
            data: { loggedOut: true },
          });
        }

        if (req.method === "POST" && action === "consent") {
          const bodyRes = await readJsonBody(req, 8_192);
          if (!bodyRes.ok) {
            return sendApiError(res, bodyRes.status, requestId, bodyRes.code, bodyRes.message);
          }
          const parsed = ConsentUpdateSchema.safeParse(bodyRes.data);
          if (!parsed.success) {
            return sendApiError(
              res,
              400,
              requestId,
              "invalid_request",
              parsed.error.issues[0]?.message || "Invalid consent preferences payload."
            );
          }

          const updated = await store.updateUserPrivacyPreferences(active.user.id, parsed.data);
          if (!updated) {
            return sendApiError(res, 404, requestId, "user_not_found", "User record not found.");
          }

          return sendApiJson(res, 200, {
            ok: true,
            requestId,
            data: {
              aiCodeConsent: updated.aiCodeConsent,
              osvLookupConsent: updated.osvLookupConsent,
              deterministicOnly: updated.deterministicOnly,
            },
          });
        }

        if (req.method === "DELETE" && action === "delete_account") {
          const resDel = await store.deleteAllUserAccountData(active.user.id);
          clearAuthCookies(req, res, env);
          logEvent("info", "api_auth_account_deleted", {
            requestId,
            deletedRunsCount: resDel.deletedRunsCount,
          });
          return sendApiJson(res, 200, {
            ok: true,
            requestId,
            data: {
              deleted: true,
              deletedRunsCount: resDel.deletedRunsCount,
            },
          });
        }
      }

      return sendApiError(
        res,
        405,
        requestId,
        "method_not_allowed",
        "Unsupported auth action or HTTP method."
      );
    } catch (err) {
      if (err instanceof GitHubAppConfigError || err instanceof SessionConfigError) {
        return sendApiError(res, err.status, requestId, err.code, err.message);
      }
      logEvent("error", "api_auth_unexpected_error", { requestId, error: err });
      return sendApiError(res, 500, requestId, "auth_failed", "Authentication operation failed.");
    }
  };
}

export default createAuthHandler();
