import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  applySecurityAndCorsHeaders,
  extractClientIp,
  generateRequestId,
  hashClientIp,
  logEvent,
  sendApiError,
  sendApiJson,
} from "../src/lib/api/http.ts";
import { getDatabaseClient, isDatabaseConfigured } from "../src/lib/db/client.ts";
import { createDrizzlePhase4Store, type Phase4Store } from "../src/lib/db/repositories.ts";
import {
  createGitHubAppAdapter,
  type GitHubAppAdapter,
} from "../src/lib/githubApp/appAuth.ts";
import type { LlmAdapter } from "../src/lib/llm/adapter.ts";
import {
  executePrReviewJob,
  type PrReviewRunnerDeps,
} from "../src/lib/prReview/diffAnalyzer.ts";
import type { publishPrReviewToGitHub } from "../src/lib/prReview/githubPublisher.ts";
import {
  createUpstashProtection,
  type RateLimiterLike,
  type RedisLike,
} from "../src/lib/protection/redisProtection.ts";
import {
  dispatchAnalysisJob,
  processAnalysisJob,
  type JobDispatchResult,
} from "../src/lib/webhooks/jobQueue.ts";
import {
  extractWebhookInstallationRepos,
  MAX_WEBHOOK_BYTES,
  readRawBodyBuffer,
  verifyGitHubWebhookSignature,
  verifyInternalJobDispatchSignature,
  verifyQStashSignature,
} from "../src/lib/webhooks/webhookHandler.ts";

/**
 * Disable Vercel's automatic body parsing so `@vercel/node` preserves the raw unconsumed
 * request stream required for exact byte-level `X-Hub-Signature-256` HMAC-SHA256 verification.
 */
export const config = {
  api: {
    bodyParser: false,
  },
};

const JobRunRequestSchema = z.object({
  jobId: z.string().uuid().optional(),
});

function getQueryParams(
  req: IncomingMessage & { query?: Record<string, string | string[]> }
): URLSearchParams {
  const params = new URLSearchParams();
  if (req.url && req.url.includes("?")) {
    try {
      const u = new URL(req.url, "http://localhost");
      u.searchParams.forEach((v, k) => params.set(k, v));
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

export interface WebhooksHandlerDeps {
  env?: Record<string, string | undefined>;
  store?: Phase4Store | null;
  redis?: RedisLike | null;
  ratelimit?: RateLimiterLike | null;
  appAdapter?: GitHubAppAdapter;
  fetchFn?: typeof globalThis.fetch;
  scanOsvFn?: PrReviewRunnerDeps["scanOsvFn"];
  createLlmAdapterFn?: (mode: "fast" | "reasoning") => LlmAdapter;
  publishFn?: typeof publishPrReviewToGitHub;
  dispatchFn?: (jobId: string) => Promise<JobDispatchResult>;
  budgetMs?: number;
  nowFn?: () => number;
}

export function createWebhooksHandler(deps: WebhooksHandlerDeps = {}) {
  return async function webhooksHandler(
    req: IncomingMessage & { rawBody?: Buffer | string; body?: unknown; query?: Record<string, string | string[]> },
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
        "Postgres database must be configured for webhooks and job processing."
      );
    }

    const upstash =
      deps.redis !== undefined
        ? deps.redis
          ? { redis: deps.redis, ratelimit: deps.ratelimit ?? null }
          : null
        : createUpstashProtection(env);

    const rawRes = await readRawBodyBuffer(req, MAX_WEBHOOK_BYTES);
    if (!rawRes.ok) {
      return sendApiError(res, rawRes.status, requestId, rawRes.code, rawRes.message);
    }

    const params = getQueryParams(req);
    const action = (params.get("action") || "github").trim().toLowerCase();
    const appAdapter = deps.appAdapter || createGitHubAppAdapter(env);

    // ------------------------------------------------------------------------
    // Route 1: POST /api/webhooks?action=run_job (rewritten from /api/jobs/run)
    // Authenticated exclusively by QStash Upstash-Signature OR Internal HMAC.
    // ------------------------------------------------------------------------
    if (action === "run_job") {
      if (!upstash?.redis) {
        return sendApiError(
          res,
          503,
          requestId,
          "protection_unconfigured",
          "Redis distributed lock protection is required to run background jobs."
        );
      }

      const qstashSig = req.headers?.["upstash-signature"];
      const internalSig = req.headers?.["x-repomedic-job-signature"];
      const qstashValid = verifyQStashSignature(rawRes.rawBody, qstashSig, env, null, nowMs);
      const internalValid = verifyInternalJobDispatchSignature(
        rawRes.rawBody,
        internalSig,
        env,
        nowMs
      );
      if (!qstashValid && !internalValid) {
        logEvent("warn", "api_job_run_unauthorized", { requestId });
        return sendApiError(
          res,
          401,
          requestId,
          "unauthorized",
          "Missing or invalid job dispatch signature."
        );
      }

      let parsedBody: unknown = {};
      try {
        const text = rawRes.rawBody.toString("utf8").trim();
        parsedBody = text ? JSON.parse(text) : {};
      } catch {
        return sendApiError(res, 400, requestId, "invalid_json", "Malformed JSON job payload.");
      }

      const checked = JobRunRequestSchema.safeParse(parsedBody);
      if (!checked.success) {
        return sendApiError(res, 400, requestId, "invalid_request", "Invalid jobId parameter.");
      }

      try {
        const result = await processAnalysisJob(checked.data.jobId, {
          store,
          redis: upstash.redis,
          appAdapter,
          budgetMs: deps.budgetMs,
          nowMs,
          executePrJobFn: (ctx) =>
            executePrReviewJob(ctx, {
              env,
              store,
              redis: upstash.redis,
              fetchFn: deps.fetchFn,
              scanOsvFn: deps.scanOsvFn,
              createLlmAdapterFn: deps.createLlmAdapterFn,
              publishFn: deps.publishFn,
              nowMs,
            }),
        });

        if (result.status === "rescheduled" && result.job?.id) {
          const followup = await dispatchAnalysisJob(result.job.id, {
            env,
            fetchFn: deps.fetchFn,
            nowMs,
            delaySeconds: 10,
            allowSyncInternalDispatch: false,
          });
          if (!followup.dispatched || followup.mode !== "qstash") {
            logEvent("warn", "api_job_rescheduled_without_qstash_followup", {
              requestId,
              jobId: result.job.id,
              mode: followup.mode,
              reason: followup.reason,
            });
            return sendApiError(
              res,
              503,
              requestId,
              "job_rescheduled_retry_required",
              "PR job checkpointed and rescheduled in Postgres; durable follow-up dispatch unavailable so caller retry is required."
            );
          }
          return sendApiJson(res, 200, {
            ok: true,
            requestId,
            data: { ...result, followupDispatch: followup },
          });
        }

        return sendApiJson(res, 200, {
          ok: true,
          requestId,
          data: result,
        });
      } catch (err) {
        logEvent("error", "api_job_run_failed", { requestId, error: err });
        return sendApiError(
          res,
          503,
          requestId,
          "job_execution_unavailable",
          "Failed to acquire job lock or execute background job cleanly."
        );
      }
    }

    // ------------------------------------------------------------------------
    // Route 2: POST /api/webhooks?action=github (rewritten /api/webhooks/github)
    // Raw-body HMAC verification + durable webhook_deliveries dedupe -> 202
    // ------------------------------------------------------------------------
    const webhookSecret = env.GITHUB_WEBHOOK_SECRET;
    if (!webhookSecret || !webhookSecret.trim()) {
      logEvent("error", "api_webhook_secret_unconfigured", { requestId });
      return sendApiError(
        res,
        503,
        requestId,
        "webhook_unconfigured",
        "GITHUB_WEBHOOK_SECRET is not configured on the server."
      );
    }

    const sigOk = verifyGitHubWebhookSignature(
      rawRes.rawBody,
      req.headers?.["x-hub-signature-256"],
      webhookSecret
    );
    if (!sigOk) {
      logEvent("warn", "api_webhook_invalid_signature", { requestId });
      return sendApiError(
        res,
        401,
        requestId,
        "invalid_webhook_signature",
        "Webhook signature verification failed."
      );
    }

    if (upstash?.ratelimit) {
      const ipHash = hashClientIp(extractClientIp(req));
      const rl = await upstash.ratelimit.limit(`webhook:${ipHash}`).catch(() => null);
      if (rl && !rl.success) {
        return sendApiError(
          res,
          429,
          requestId,
          "rate_limit_exceeded",
          "Too many webhook deliveries."
        );
      }
    }

    const rawDelivery = req.headers?.["x-github-delivery"];
    const deliveryId = (Array.isArray(rawDelivery) ? rawDelivery[0] : rawDelivery || "").trim();
    const rawEvent = req.headers?.["x-github-event"];
    const eventType = (Array.isArray(rawEvent) ? rawEvent[0] : rawEvent || "").trim().toLowerCase();

    if (!deliveryId || !eventType) {
      return sendApiError(
        res,
        400,
        requestId,
        "missing_webhook_headers",
        "Missing X-GitHub-Delivery or X-GitHub-Event header."
      );
    }

    let payload: Record<string, any>;
    try {
      payload = JSON.parse(rawRes.rawBody.toString("utf8")) as Record<string, any>;
    } catch {
      return sendApiError(res, 400, requestId, "invalid_json", "Malformed webhook JSON body.");
    }

    const installationId =
      typeof payload?.installation?.id === "number" && Number.isFinite(payload.installation.id)
        ? payload.installation.id
        : null;

    // Durable delivery deduplication & failed/incomplete redelivery recovery
    const delivery = await store.recordWebhookDeliveryIfNew({
      deliveryId,
      installationId,
      eventType,
      status: "accepted",
      nowMs,
    });
    if (!delivery.inserted) {
      const existingStatus = delivery.record?.status;
      const existingJob = await store.getAnalysisJobByDeliveryId(deliveryId);

      // Completed or ignored deliveries, or active deliveries that already have a job, are true duplicates
      const alreadyHandled =
        existingStatus === "processed" ||
        existingStatus === "ignored" ||
        (existingStatus === "accepted" && existingJob != null);

      if (alreadyHandled) {
        return sendApiJson(res, 202, {
          ok: true,
          requestId,
          data: {
            accepted: true,
            duplicate: true,
            deliveryId,
            status: existingStatus || "accepted",
            ...(existingJob ? { jobId: existingJob.id, jobStatus: existingJob.status } : {}),
          },
        });
      }

      // Failed delivery or stale crashed delivery without a job -> atomically reclaim to retry safely
      const reclaim = await store.reclaimWebhookDelivery(deliveryId, nowMs, 15_000);
      if (!reclaim.reclaimed) {
        return sendApiJson(res, 202, {
          ok: true,
          requestId,
          data: {
            accepted: true,
            duplicate: true,
            deliveryId,
            status: reclaim.record?.status || existingStatus || "accepted",
          },
        });
      }
    }

    try {
      // Handle GitHub App installation & repository lifecycle events
      if (eventType === "installation" && installationId != null) {
        const instObj = payload.installation || {};
        const acc = instObj.account || {};
        await store.applyInstallationWebhookEvent({
          action: String(payload.action || ""),
          installationId,
          accountId: typeof acc.id === "number" ? acc.id : undefined,
          accountType: acc.type === "Organization" ? "Organization" : "User",
          accountLogin: typeof acc.login === "string" ? acc.login : undefined,
          permissions: (instObj.permissions || {}) as Record<string, string>,
          suspendedAt: instObj.suspended_at ? new Date(instObj.suspended_at) : null,
          revokedAt: payload.action === "deleted" ? new Date(nowMs) : null,
          repositoriesAdded: extractWebhookInstallationRepos(payload.repositories),
        });
        await store.updateWebhookDeliveryStatus(deliveryId, "processed");
        return sendApiJson(res, 202, {
          ok: true,
          requestId,
          data: { accepted: true, duplicate: false, deliveryId, eventType },
        });
      }

      if (eventType === "installation_repositories" && installationId != null) {
        await store.applyInstallationWebhookEvent({
          action: String(payload.action || "repositories"),
          installationId,
          repositoriesAdded: extractWebhookInstallationRepos(payload.repositories_added),
          repositoriesRemoved: extractWebhookInstallationRepos(payload.repositories_removed),
        });
        await store.updateWebhookDeliveryStatus(deliveryId, "processed");
        return sendApiJson(res, 202, {
          ok: true,
          requestId,
          data: { accepted: true, duplicate: false, deliveryId, eventType },
        });
      }

      // Handle pull_request closed -> M7.3 Fix PR merge / close tracking
      const prAction = String(payload.action || "").toLowerCase();
      if (eventType === "pull_request" && prAction === "closed") {
        const repoPayload = payload.repository || {};
        const fullName = typeof repoPayload.full_name === "string" ? repoPayload.full_name : "";
        const parts = fullName.split("/");
        const owner = (repoPayload.owner?.login || parts[0] || "").trim().toLowerCase();
        const name = (repoPayload.name || parts[1] || "").trim().toLowerCase();
        const pr = payload.pull_request || {};
        const prNumber = typeof pr.number === "number" ? pr.number : Number(payload.number);
        const headBranch = typeof pr.head?.ref === "string" ? pr.head.ref : null;
        const headSha = typeof pr.head?.sha === "string" ? pr.head.sha : null;
        const merged = Boolean(pr.merged);
        const eventTsStr = merged ? pr.merged_at || pr.closed_at : pr.closed_at;
        const parsedTs = typeof eventTsStr === "string" ? Date.parse(eventTsStr) : NaN;
        const eventAtMs = Number.isFinite(parsedTs) ? parsedTs : nowMs;

        if (!owner || !name || !Number.isFinite(prNumber)) {
          await store.updateWebhookDeliveryStatus(deliveryId, "ignored");
          return sendApiJson(res, 202, {
            ok: true,
            requestId,
            data: { accepted: true, ignored: true, reason: "incomplete_pr_closed_payload" },
          });
        }

        const repoRecord = await store.upsertRepository({
          githubRepoId: typeof repoPayload.id === "number" ? repoPayload.id : null,
          owner,
          name,
          isPrivate: Boolean(repoPayload.private),
          defaultBranch:
            typeof repoPayload.default_branch === "string" ? repoPayload.default_branch : null,
        });
        const updatedFixes = await store.updateFixOutcomeFromWebhook({
          repositoryId: repoRecord.id,
          prNumber,
          headBranch,
          headSha,
          outcome: merged ? "merged" : "closed_unmerged",
          eventAtMs,
        });
        await store.updateWebhookDeliveryStatus(deliveryId, "processed");
        return sendApiJson(res, 202, {
          ok: true,
          requestId,
          data: {
            accepted: true,
            duplicate: false,
            deliveryId,
            eventType,
            action: "closed",
            updatedFixes,
          },
        });
      }

      // Handle external CI completion (check_run / check_suite completed; exclude RepoMedic's own Check Run)
      const rawAction = String(payload.action || "").toLowerCase();
      if ((eventType === "check_run" || eventType === "check_suite") && rawAction === "completed") {
        const repoPayload = payload.repository || {};
        const fullName = typeof repoPayload.full_name === "string" ? repoPayload.full_name : "";
        const parts = fullName.split("/");
        const owner = (repoPayload.owner?.login || parts[0] || "").trim().toLowerCase();
        const name = (repoPayload.name || parts[1] || "").trim().toLowerCase();

        const checkObj = eventType === "check_run" ? payload.check_run || {} : payload.check_suite || {};
        const selfAppId = Number(env.GITHUB_APP_ID || 0);
        const eventAppId = typeof checkObj?.app?.id === "number" ? checkObj.app.id : null;
        if (
          (eventType === "check_run" && checkObj.name === "RepoMedic PR Review") ||
          (selfAppId > 0 && eventAppId === selfAppId)
        ) {
          await store.updateWebhookDeliveryStatus(deliveryId, "ignored");
          return sendApiJson(res, 202, {
            ok: true,
            requestId,
            data: {
              accepted: true,
              ignored: true,
              deliveryId,
              reason: "self_check_run_ignored",
            },
          });
        }

        const headSha = typeof checkObj.head_sha === "string" ? checkObj.head_sha.trim() : "";
        const conclusion = typeof checkObj.conclusion === "string" ? checkObj.conclusion.trim().toLowerCase() : "";
        const outcome: "ci_passed" | "ci_failed" | null =
          conclusion === "success" || conclusion === "neutral"
            ? "ci_passed"
            : ["failure", "timed_out", "action_required", "cancelled", "stale"].includes(conclusion)
              ? "ci_failed"
              : null;

        if (!owner || !name || !headSha || !outcome) {
          await store.updateWebhookDeliveryStatus(deliveryId, "ignored");
          return sendApiJson(res, 202, {
            ok: true,
            requestId,
            data: { accepted: true, ignored: true, reason: "unsupported_ci_conclusion" },
          });
        }

        const completedStr = checkObj.completed_at || checkObj.updated_at;
        const parsedTs = typeof completedStr === "string" ? Date.parse(completedStr) : NaN;
        const eventAtMs = Number.isFinite(parsedTs) ? parsedTs : nowMs;
        const linkedPr =
          Array.isArray(checkObj.pull_requests) && checkObj.pull_requests.length > 0
            ? checkObj.pull_requests[0]
            : null;
        const linkedPrNumber =
          typeof linkedPr?.number === "number" && Number.isFinite(linkedPr.number)
            ? linkedPr.number
            : null;
        const linkedHeadBranch =
          typeof linkedPr?.head?.ref === "string" ? linkedPr.head.ref : null;

        const repoRecord = await store.upsertRepository({
          githubRepoId: typeof repoPayload.id === "number" ? repoPayload.id : null,
          owner,
          name,
          isPrivate: Boolean(repoPayload.private),
          defaultBranch:
            typeof repoPayload.default_branch === "string" ? repoPayload.default_branch : null,
        });
        const updatedFixes = await store.updateFixOutcomeFromWebhook({
          repositoryId: repoRecord.id,
          prNumber: linkedPrNumber,
          headBranch: linkedHeadBranch,
          headSha,
          outcome,
          ciConclusion: conclusion,
          isCompleteReevaluation: false,
          eventAtMs,
        });
        await store.updateWebhookDeliveryStatus(deliveryId, "processed");
        return sendApiJson(res, 202, {
          ok: true,
          requestId,
          data: {
            accepted: true,
            duplicate: false,
            deliveryId,
            eventType,
            updatedFixes,
          },
        });
      }

      // Handle pull_request opened / synchronize / reopened events
      if (
        eventType === "pull_request" &&
        (prAction === "opened" || prAction === "synchronize" || prAction === "reopened")
      ) {
        const repoPayload = payload.repository || {};
        const fullName = typeof repoPayload.full_name === "string" ? repoPayload.full_name : "";
        const parts = fullName.split("/");
        const owner = (repoPayload.owner?.login || parts[0] || "").trim().toLowerCase();
        const name = (repoPayload.name || parts[1] || "").trim().toLowerCase();
        const pr = payload.pull_request || {};
        const headSha = typeof pr.head?.sha === "string" ? pr.head.sha.trim() : "";
        const baseSha = typeof pr.base?.sha === "string" ? pr.base.sha.trim() : null;
        const prNumber = typeof pr.number === "number" ? pr.number : Number(payload.number);

        if (!owner || !name || !headSha || !Number.isFinite(prNumber)) {
          await store.updateWebhookDeliveryStatus(deliveryId, "ignored");
          return sendApiJson(res, 202, {
            ok: true,
            requestId,
            data: { accepted: true, ignored: true, reason: "incomplete_pr_payload" },
          });
        }

        // Verify installation isn't revoked/suspended when private repository
        const isPrivate = Boolean(repoPayload.private);
        if (isPrivate) {
          if (installationId == null) {
            await store.updateWebhookDeliveryStatus(deliveryId, "ignored");
            return sendApiJson(res, 202, {
              ok: true,
              requestId,
              data: { accepted: true, ignored: true, reason: "private_missing_installation" },
            });
          }
          const instRecord = await store.getInstallationByGitHubId(installationId);
          if (instRecord && (instRecord.revokedAt || instRecord.suspendedAt)) {
            await store.updateWebhookDeliveryStatus(deliveryId, "ignored");
            return sendApiJson(res, 202, {
              ok: true,
              requestId,
              data: { accepted: true, ignored: true, reason: "installation_inactive" },
            });
          }
        }

        const repoRecord = await store.upsertRepository({
          githubRepoId: typeof repoPayload.id === "number" ? repoPayload.id : null,
          owner,
          name,
          isPrivate,
          defaultBranch:
            typeof repoPayload.default_branch === "string" ? repoPayload.default_branch : null,
        });

        // Reset tracked fix PR CI outcome when a new commit headSha is pushed onto the PR
        if (prAction === "synchronize" || prAction === "reopened") {
          const updatedAtStr = pr.updated_at;
          const parsedSyncTs = typeof updatedAtStr === "string" ? Date.parse(updatedAtStr) : NaN;
          await store.updateFixOutcomeFromWebhook({
            repositoryId: repoRecord.id,
            prNumber,
            headBranch: typeof pr.head?.ref === "string" ? pr.head.ref : null,
            headSha,
            outcome: "ci_pending",
            ciConclusion: null,
            eventAtMs: Number.isFinite(parsedSyncTs) ? parsedSyncTs : nowMs,
          });
        }

        const enqueued = await store.enqueueAnalysisJob({
          deliveryId,
          repositoryId: repoRecord.id,
          installationId,
          jobType: "pr_review",
          commitSha: headSha,
          baseSha,
          prNumber,
          nowMs,
        });

        // Durable enqueue completed FIRST; dispatch NEVER blocks on full synchronous PR analysis.
        const dispatch = deps.dispatchFn
          ? await deps.dispatchFn(enqueued.job.id).catch((err) => ({
              dispatched: false,
              mode: "deferred_cron" as const,
              reason: err instanceof Error ? err.message : "dispatch_error",
            }))
          : await dispatchAnalysisJob(enqueued.job.id, {
              env,
              fetchFn: deps.fetchFn,
              nowMs,
              allowSyncInternalDispatch: false,
            });

        return sendApiJson(res, 202, {
          ok: true,
          requestId,
          data: {
            accepted: true,
            duplicate: enqueued.action === "duplicate",
            deliveryId,
            jobId: enqueued.job.id,
            jobStatus: enqueued.job.status,
            dispatch,
          },
        });
      }

      await store.updateWebhookDeliveryStatus(deliveryId, "ignored");
      return sendApiJson(res, 202, {
        ok: true,
        requestId,
        data: { accepted: true, ignored: true, deliveryId, eventType },
      });
    } catch (err) {
      await store.updateWebhookDeliveryStatus(deliveryId, "failed").catch(() => {});
      logEvent("error", "api_webhook_processing_error", { requestId, deliveryId, error: err });
      return sendApiError(res, 500, requestId, "webhook_failed", "Failed to process webhook.");
    }
  };
}

export default createWebhooksHandler();
