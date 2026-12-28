import type { IncomingMessage, ServerResponse } from "node:http";
import {
  applySecurityAndCorsHeaders,
  generateRequestId,
  logEvent,
  sendApiError,
  sendApiJson,
} from "../src/lib/api/http.ts";
import { isDatabaseConfigured } from "../src/lib/db/client.ts";
import { isGitHubAppConfigured } from "../src/lib/githubApp/appAuth.ts";
import { isOAuthTokenEncryptionConfigured } from "../src/lib/auth/oauthTokenCrypto.ts";
import { isSessionSecretConfigured } from "../src/lib/auth/session.ts";
import {
  isKillSwitchEnabled,
  isRedisConfigured,
  parseDailyBudgetUsd,
} from "../src/lib/protection/redisProtection.ts";

export function createHealthHandler(
  deps: { env?: Record<string, string | undefined> } = {}
) {
  return async function healthHandler(req: IncomingMessage, res: ServerResponse) {
    const env = deps.env || process.env;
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

    const killSwitchActive = isKillSwitchEnabled(env);
    const redisConfigured = isRedisConfigured(env);
    const llmKeyConfigured = Boolean(
      typeof env.LLM_API_KEY === "string" && env.LLM_API_KEY.trim()
    );
    const fastModel = (env.LLM_MODEL_FAST || "").trim() || null;
    const reasonModel = (env.LLM_MODEL_REASON || "").trim() || null;
    const dailyBudgetUsd = parseDailyBudgetUsd(env);

    const status = killSwitchActive ? "degraded_kill_switch" : "healthy";

    logEvent("info", "api_health_check", {
      requestId,
      status,
      killSwitchActive,
      redisConfigured,
    });

    return sendApiJson(res, 200, {
      ok: true,
      requestId,
      data: {
        status,
        service: "repomedic-api",
        timestamp: new Date().toISOString(),
        llm: {
          provider: (env.LLM_PROVIDER || "google").trim().toLowerCase(),
          killSwitchActive,
          apiKeyConfigured: llmKeyConfigured,
          fastModelConfigured: Boolean(fastModel),
          reasoningModelConfigured: Boolean(reasonModel),
          fastModel,
          reasoningModel: reasonModel,
          dailyBudgetUsd,
        },
        protection: {
          redisConfigured,
          databaseConfigured: isDatabaseConfigured(env),
          githubAppConfigured: isGitHubAppConfigured(env),
          sessionSecretConfigured: isSessionSecretConfigured(env),
          oauthTokenEncryptionConfigured: isOAuthTokenEncryptionConfigured(env),
          webhookSecretConfigured: Boolean(
            typeof env.GITHUB_WEBHOOK_SECRET === "string" && env.GITHUB_WEBHOOK_SECRET.trim()
          ),
          qstashConfigured: Boolean(
            typeof env.QSTASH_TOKEN === "string" && env.QSTASH_TOKEN.trim()
          ),
          githubServerTokenConfigured: Boolean(
            typeof env.GITHUB_SERVER_TOKEN === "string" && env.GITHUB_SERVER_TOKEN.trim()
          ),
          usageAdminConfigured: Boolean(
            typeof env.USAGE_ADMIN_TOKEN === "string" && env.USAGE_ADMIN_TOKEN.trim().length >= 16
          ),
        },
      },
    });
  };
}

export default createHealthHandler();
