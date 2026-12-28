import type { IncomingMessage, ServerResponse } from "node:http";
import { GHError } from "../src/services/githubApi.js";
import {
  HistoryQuerySchema,
  INDEX_ANALYZER_VERSION,
  PrivateAnalyzeRequestSchema,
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
import {
  hashOpaqueToken,
  readSessionCookie,
  verifyCsrfHeader,
} from "../src/lib/auth/session.ts";
import { getDatabaseClient, isDatabaseConfigured } from "../src/lib/db/client.ts";
import {
  createDrizzlePhase4Store,
  RETENTION_POLICY,
  type Phase4Store,
} from "../src/lib/db/repositories.ts";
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
  buildTrendPoints,
  compareServerSnapshots,
  formatServerSnapshot,
} from "../src/lib/history/historyService.ts";
import {
  createUpstashProtection,
  type RateLimiterLike,
} from "../src/lib/protection/redisProtection.ts";

export interface HistoryHandlerDeps {
  env?: Record<string, string | undefined>;
  store?: Phase4Store | null;
  appAdapter?: GitHubAppAdapter;
  ratelimit?: RateLimiterLike | null;
  evidenceDeps?: BuildServerEvidenceDeps;
  authorizeRepoAccessFn?: typeof authorizeRepoAccess;
  fetchFn?: typeof globalThis.fetch;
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

export function createHistoryHandler(deps: HistoryHandlerDeps = {}) {
  return async function historyHandler(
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

    const appAdapter = deps.appAdapter || createGitHubAppAdapter(env);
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
        "Postgres history database is not configured on the server."
      );
    }

    const upstash =
      deps.ratelimit !== undefined
        ? deps.ratelimit
          ? { ratelimit: deps.ratelimit }
          : null
        : createUpstashProtection(env);

    if (!upstash) {
      logEvent("error", "api_history_redis_unconfigured", { requestId });
      return sendApiError(
        res,
        503,
        requestId,
        "protection_unconfigured",
        "Redis rate-limit protection must be configured for repository history and server scans."
      );
    }

    const ipHash = hashClientIp(extractClientIp(req));
    let rl: { success?: boolean } | null = null;
    try {
      rl = await upstash.ratelimit.limit(`history:${ipHash}`);
    } catch (rlErr) {
      logEvent("error", "api_history_ratelimit_unavailable", {
        requestId,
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
        "Too many history requests. Please retry shortly."
      );
    }

    const params = getQueryParams(req);
    const authorize = deps.authorizeRepoAccessFn || authorizeRepoAccess;
    const abortController = new AbortController();
    res.on?.("close", () => {
      if (!res.writableEnded) abortController.abort();
    });

    try {
      // GET /api/repos/:owner/:repo/history — snapshots, trends & diff
      if (req.method === "GET") {
        const parsedQuery = HistoryQuerySchema.safeParse({
          owner: params.get("owner"),
          repo: params.get("repo"),
          limit: params.get("limit") || undefined,
        });
        if (!parsedQuery.success) {
          return sendApiError(
            res,
            400,
            requestId,
            "invalid_request",
            "Valid owner and repo parameters are required."
          );
        }

        const { owner, repo, limit } = parsedQuery.data;
        const access: RepoAccessDecision = await authorize({
          req,
          repoUrl: `https://github.com/${owner}/${repo}`,
          requiresAi: false,
          store,
          appAdapter,
          env,
          fetchFn: deps.fetchFn,
          signal: abortController.signal,
        });

        const rawRows = await store.getRepoHistorySnapshots({
          owner: access.owner,
          name: access.repo,
          userId: access.user?.id ?? null,
          limit,
        });

        const snapshots = rawRows.map((entry) => formatServerSnapshot(entry.run, entry.findings));
        const trends = buildTrendPoints(snapshots);
        const latestDiff =
          snapshots.length >= 2 ? compareServerSnapshots(snapshots[1], snapshots[0]) : null;

        return sendApiJson(res, 200, {
          ok: true,
          requestId,
          data: {
            repoKey: access.repoKey,
            isPrivate: access.isPrivate,
            retentionPolicy: RETENTION_POLICY,
            snapshots,
            trends,
            latestDiff,
          },
        });
      }

      // Mutating routes (POST deterministic private scan, DELETE tenant-scoped history) require CSRF
      if (req.method === "POST") {
        if (readSessionCookie(req, env, nowMs) && !verifyCsrfHeader(req)) {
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
        const parsedBody = PrivateAnalyzeRequestSchema.safeParse(bodyRes.data);
        if (!parsedBody.success) {
          return sendApiError(
            res,
            400,
            requestId,
            "invalid_request",
            parsedBody.error.issues[0]?.message || "Invalid repository analysis request."
          );
        }

        const access = await authorize({
          req,
          repoUrl: parsedBody.data.repoUrl,
          requiresAi: false,
          requestedDeterministicOnly: parsedBody.data.deterministicOnly,
          requestedDisableOsv: parsedBody.data.disableOsv,
          store,
          appAdapter,
          env,
          fetchFn: deps.fetchFn,
          signal: abortController.signal,
        });

        const { bundle, analysis } = await buildServerEvidenceBundle(parsedBody.data.repoUrl, {
          githubToken: access.githubToken,
          allowPrivateAuthorized: access.isPrivate,
          allowOsvLookup: access.allowOsvLookup,
          allowScorecard: access.allowScorecard,
          signal: abortController.signal,
          nowMs,
          deps: deps.evidenceDeps,
        });

        let savedRunId: string | null = null;
        if (parsedBody.data.saveHistory && (!access.isPrivate || access.user)) {
          const repoRecord = await store.upsertRepository({
            githubRepoId: access.githubRepoId,
            owner: access.owner,
            name: access.repo,
            isPrivate: access.isPrivate,
            defaultBranch: access.defaultBranch,
          });
          const commitSha = bundle.resolvedCommitSha || access.defaultBranch || "head";
          const acquired = await store.acquireOrReuseAnalysisRun({
            repositoryId: repoRecord.id,
            commitSha,
            scoringVersion: `v${bundle.scoringVersion}`,
            analyzerVersion: INDEX_ANALYZER_VERSION,
            isPrivate: access.isPrivate,
            triggeredByUserId: access.user?.id ?? null,
            bypassCache: true,
            nowMs,
          });
          if (acquired.action === "acquired") {
            const finalized = await store.finalizeAnalysisRun({
              runId: acquired.run.id,
              status:
                analysis.fileTreeState === "truncated" ||
                analysis.vulnerabilityScan?.status === "partial"
                  ? "partial"
                  : "completed",
              healthScore: analysis.healthScore ?? null,
              riskScore: analysis.riskScore ?? null,
              securityScore: analysis.securityScore ?? null,
              osvSummaryJson: {
                status: analysis.vulnerabilityScan?.status ?? "not_scanned",
                advisoryCount: Array.isArray(analysis.vulnerabilities)
                  ? analysis.vulnerabilities.length
                  : 0,
              },
              metricsJson: {
                scoreStatus: analysis.scoreStatus || {},
                fileTreeState: analysis.fileTreeState || "unavailable",
              },
              partialReasons:
                analysis.fileTreeState === "truncated" ? ["truncated_file_tree"] : [],
              symbols: [],
              findingsList: [],
              nowMs,
            });
            savedRunId = finalized.id;
          }

          if (parsedBody.data.scheduleDaily && access.user) {
            const sub = await store.upsertRepoSubscription({
              userId: access.user.id,
              repositoryId: repoRecord.id,
              installationId: access.installation?.id ?? null,
              deterministicOnly:
                Boolean(access.user.deterministicOnly) || parsedBody.data.deterministicOnly,
              allowOsvLookup: access.allowOsvLookup,
              cadence: "daily",
            });
            await store.markSubscriptionScanned(sub.id, nowMs);
          }
        }

        return sendApiJson(res, 200, {
          ok: true,
          requestId,
          data: {
            analysis,
            bundle,
            savedRunId,
            policy: {
              isPrivate: access.isPrivate,
              aiAllowed: access.aiAllowed,
              allowOsvLookup: access.allowOsvLookup,
              allowScorecard: access.allowScorecard,
            },
          },
        });
      }

      if (req.method === "DELETE") {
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
            "Authenticated session is required to delete repository history."
          );
        }
        const active = await store.getActiveUserSession(
          cookie.sid,
          hashOpaqueToken(cookie.sid),
          nowMs
        );
        if (!active) {
          return sendApiError(res, 401, requestId, "session_expired", "Session expired or revoked.");
        }

        const parsedQuery = HistoryQuerySchema.safeParse({
          owner: params.get("owner"),
          repo: params.get("repo"),
        });
        if (!parsedQuery.success) {
          return sendApiError(
            res,
            400,
            requestId,
            "invalid_request",
            "Valid owner and repo parameters are required."
          );
        }

        const delResult = await store.deleteRepositoryHistoryForUser(
          active.user.id,
          parsedQuery.data.owner,
          parsedQuery.data.repo
        );

        return sendApiJson(res, 200, {
          ok: true,
          requestId,
          data: {
            deleted: true,
            owner: parsedQuery.data.owner.toLowerCase(),
            repo: parsedQuery.data.repo.toLowerCase(),
            deletedRunsCount: delResult.deletedRunsCount,
          },
        });
      }

      return sendApiError(res, 405, requestId, "method_not_allowed", "Method not allowed.");
    } catch (err) {
      if (
        err instanceof InvalidRepoUrlError ||
        err instanceof PrivateRepoForbiddenError ||
        err instanceof AuthRequiredError ||
        err instanceof AiConsentForbiddenError ||
        err instanceof InstallationAccessError
      ) {
        return sendApiError(res, err.status, requestId, err.code, err.message);
      }
      if (err instanceof GHError) {
        const mappedStatus =
          err.status === 404 ? 404 : err.status === 403 || err.status === 429 ? 429 : 502;
        return sendApiError(res, mappedStatus, requestId, `github_${err.code}`, err.message);
      }
      logEvent("error", "api_history_unexpected_error", { requestId, error: err });
      return sendApiError(res, 500, requestId, "history_failed", "History request failed.");
    }
  };
}

export default createHistoryHandler();
