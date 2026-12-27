import crypto from "node:crypto";
import { RELEASE_CRON_LOCK_LUA } from "../cron/cronService.ts";
import type { AnalysisJobRecord, Phase4Store } from "../db/repositories.ts";
import type { GitHubAppAdapter } from "../githubApp/appAuth.ts";
import { InstallationAccessError } from "../githubApp/appAuth.ts";
import type { RedisLike } from "../protection/redisProtection.ts";
import { signInternalJobDispatch } from "./webhookHandler.ts";

export const JOB_EXECUTION_BUDGET_MS = 6_800; // Leaves safe headroom inside Vercel 10s limit
export const JOB_LEASE_DURATION_MS = 9_500;
export const DEFAULT_JOB_RETRY_DELAY_MS = 20_000;

export function buildJobLockKey(jobId: string): string {
  return `repomedic:job:${jobId}:lock`;
}

export async function acquireJobLock(
  redis: RedisLike,
  jobId: string,
  ttlSeconds = 15
): Promise<string | null> {
  const token = crypto.randomUUID();
  const res = await redis.set(buildJobLockKey(jobId), token, {
    nx: true,
    ex: Math.max(5, Math.trunc(ttlSeconds)),
  });
  return res === "OK" || res === true ? token : null;
}

export async function releaseJobLock(
  redis: RedisLike,
  jobId: string,
  token: string
): Promise<boolean> {
  try {
    const removed = await redis.eval(RELEASE_CRON_LOCK_LUA, [buildJobLockKey(jobId)], [token]);
    return Number(removed) > 0;
  } catch {
    return false;
  }
}

export interface JobDispatchResult {
  dispatched: boolean;
  mode: "qstash" | "internal_signed" | "deferred_cron";
  reason?: string;
}

/**
 * Dispatch an already-persisted Postgres `analysis_jobs` row via QStash (async queue enqueue).
 * Never runs full synchronous PR analysis inside webhook acknowledgment, and NEVER uses
 * unawaited fire-and-forget promises. When QStash is unavailable or unconfigured, Postgres
 * retains `status='queued'` for cron / manual worker recovery (daily on Hobby `0 3 * * *`,
 * NOT near-real-time).
 */
export async function dispatchAnalysisJob(
  jobId: string,
  opts: {
    env?: Record<string, string | undefined>;
    fetchFn?: typeof globalThis.fetch;
    nowMs?: number;
    delaySeconds?: number;
    allowSyncInternalDispatch?: boolean;
  } = {}
): Promise<JobDispatchResult> {
  const env = opts.env || process.env;
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const nowMs = opts.nowMs ?? Date.now();
  const payload = JSON.stringify({ jobId });

  const baseUrlRaw = (
    env.REPOMEDIC_APP_URL ||
    env.VERCEL_PROJECT_PRODUCTION_URL ||
    env.VERCEL_URL ||
    ""
  ).trim();
  const baseUrl = baseUrlRaw
    ? baseUrlRaw.startsWith("http")
      ? baseUrlRaw.replace(/\/+$/, "")
      : `https://${baseUrlRaw.replace(/\/+$/, "")}`
    : "";

  const jobEndpoint = baseUrl ? `${baseUrl}/api/jobs/run` : "";
  const qstashToken = (env.QSTASH_TOKEN || "").trim();

  if (qstashToken && jobEndpoint) {
    const qstashBase = (env.QSTASH_URL || "https://qstash.upstash.io").replace(/\/+$/, "");
    const publishUrl = `${qstashBase}/v2/publish/${encodeURIComponent(jobEndpoint)}`;
    const ctrl = new AbortController();
    const timeoutId = setTimeout(() => ctrl.abort(), 2_500);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${qstashToken}`,
      "Content-Type": "application/json",
      "Upstash-Retries": "3",
    };
    if (typeof opts.delaySeconds === "number" && opts.delaySeconds > 0) {
      headers["Upstash-Delay"] = `${Math.max(1, Math.trunc(opts.delaySeconds))}s`;
    }
    try {
      const res = await fetchFn(publishUrl, {
        method: "POST",
        headers,
        body: payload,
        signal: ctrl.signal,
      });
      if (res.ok) {
        return { dispatched: true, mode: "qstash" };
      }
      return {
        dispatched: false,
        mode: "qstash",
        reason: `qstash_http_${res.status}`,
      };
    } catch (err) {
      return {
        dispatched: false,
        mode: "qstash",
        reason: err instanceof Error ? err.message.slice(0, 80) : "qstash_error",
      };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // Only perform synchronous internal HTTP callback when explicitly requested (never on webhook intake)
  if (opts.allowSyncInternalDispatch) {
    const internalSecret = (env.INTERNAL_JOB_SECRET || env.CRON_SECRET || "").trim();
    if (internalSecret.length >= 16 && jobEndpoint) {
      try {
        const sig = signInternalJobDispatch(payload, internalSecret, nowMs);
        const res = await fetchFn(jobEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-RepoMedic-Job-Signature": sig,
          },
          body: payload,
        });
        if (res.ok) {
          return { dispatched: true, mode: "internal_signed" };
        }
        return {
          dispatched: false,
          mode: "internal_signed",
          reason: `internal_http_${res.status}`,
        };
      } catch (err) {
        return {
          dispatched: false,
          mode: "internal_signed",
          reason: err instanceof Error ? err.message.slice(0, 80) : "internal_dispatch_error",
        };
      }
    }
  }

  return {
    dispatched: false,
    mode: "deferred_cron",
    reason: qstashToken
      ? "missing_public_app_url"
      : "qstash_unconfigured_durable_queued",
  };
}

export interface JobExecutionResult {
  processed: boolean;
  status:
    | "completed"
    | "rescheduled"
    | "failed"
    | "superseded"
    | "locked"
    | "not_claimed";
  job?: AnalysisJobRecord;
  reason?: string;
}

export interface ExecutePrReviewDeps {
  executePrJobFn: (ctx: {
    job: AnalysisJobRecord;
    githubToken: string | null;
    owner: string;
    repo: string;
    isPrivate: boolean;
    budgetMs: number;
  }) => Promise<
    | { outcome: "completed"; checkpointJson: Record<string, unknown> }
    | { outcome: "reschedule"; checkpointJson: Record<string, unknown>; reason: string }
  >;
}

/**
 * Process one durable `analysis_jobs` item with Redis ownership lock, DB claim lease,
 * installation verification, supersede protection, partial checkpointing & retries.
 */
export async function processAnalysisJob(
  jobId: string | undefined,
  deps: {
    store: Phase4Store;
    redis: RedisLike;
    appAdapter: GitHubAppAdapter;
    budgetMs?: number;
    leaseDurationMs?: number;
    nowMs?: number;
  } & ExecutePrReviewDeps
): Promise<JobExecutionResult> {
  const nowMs = deps.nowMs ?? Date.now();
  const leaseDurationMs = deps.leaseDurationMs ?? JOB_LEASE_DURATION_MS;
  const budgetMs = deps.budgetMs ?? JOB_EXECUTION_BUDGET_MS;

  // Claim first or acquire target lock when jobId is known
  let preLockToken: string | null = null;
  if (jobId) {
    preLockToken = await acquireJobLock(deps.redis, jobId, Math.ceil(leaseDurationMs / 1000) + 5);
    if (!preLockToken) {
      return { processed: false, status: "locked", reason: "job_lock_held" };
    }
  }

  try {
    const claim = await deps.store.claimAnalysisJob({
      jobId,
      leaseDurationMs,
      nowMs,
    });
    if (!claim.claimed) {
      return { processed: false, status: "not_claimed", reason: claim.reason };
    }

    const job = claim.job;
    let postLockToken: string | null = null;
    if (!preLockToken) {
      postLockToken = await acquireJobLock(deps.redis, job.id, Math.ceil(leaseDurationMs / 1000) + 5);
      if (!postLockToken) {
        await deps.store.rescheduleAnalysisJob({
          jobId: job.id,
          delayMs: 5_000,
          errorCode: "LOCK_CONTENTION",
          errorMessage: "Concurrent worker holds job lock.",
          nowMs,
        });
        return { processed: false, status: "locked", job, reason: "job_lock_held" };
      }
    }

    const activeLockToken = preLockToken || postLockToken;
    try {
      const repo = await deps.store.getRepositoryById(job.repositoryId);
      if (!repo) {
        await deps.store.failAnalysisJob({
          jobId: job.id,
          errorCode: "REPOSITORY_NOT_FOUND",
          errorMessage: "Target repository record no longer exists.",
          nowMs,
        });
        return { processed: true, status: "failed", job, reason: "repository_not_found" };
      }

      if (!(await deps.store.isLatestPrJob(job.id))) {
        await deps.store.completeAnalysisJob({
          jobId: job.id,
          checkpointJson: { ...job.checkpointJson, skippedSuperseded: true },
          nowMs,
        });
        return { processed: false, status: "superseded", job, reason: "superseded_by_newer_sha" };
      }

      let githubToken: string | null = null;
      if (job.installationId != null) {
        const inst = await deps.store.getInstallationByGitHubId(job.installationId);
        if (inst && (inst.revokedAt || inst.suspendedAt)) {
          await deps.store.failAnalysisJob({
            jobId: job.id,
            errorCode: inst.revokedAt ? "INSTALLATION_REVOKED" : "INSTALLATION_SUSPENDED",
            errorMessage: "GitHub App installation is revoked or suspended.",
            nowMs,
          });
          return { processed: true, status: "failed", job, reason: "installation_inactive" };
        }

        try {
          const minted = await deps.appAdapter.mintInstallationToken(job.installationId);
          githubToken = minted.token;
        } catch (err) {
          if (err instanceof InstallationAccessError) {
            if (err.code === "installation_suspended") {
              await deps.store.applyInstallationWebhookEvent({
                action: "suspend",
                installationId: job.installationId,
                suspendedAt: new Date(nowMs),
              });
            } else if (err.code === "installation_revoked") {
              await deps.store.applyInstallationWebhookEvent({
                action: "deleted",
                installationId: job.installationId,
                revokedAt: new Date(nowMs),
              });
            }
            await deps.store.failAnalysisJob({
              jobId: job.id,
              errorCode: err.code.toUpperCase(),
              errorMessage: err.message,
              nowMs,
            });
            return { processed: true, status: "failed", job, reason: err.code };
          }
          const resched = await deps.store.rescheduleAnalysisJob({
            jobId: job.id,
            delayMs: DEFAULT_JOB_RETRY_DELAY_MS,
            errorCode: "TOKEN_MINT_RETRY",
            errorMessage: err instanceof Error ? err.message : "Temporary token mint failure",
            nowMs,
          });
          return {
            processed: true,
            status: resched?.status === "failed" ? "failed" : "rescheduled",
            job: resched || job,
            reason: "token_mint_retry",
          };
        }
      } else if (repo.isPrivate) {
        await deps.store.failAnalysisJob({
          jobId: job.id,
          errorCode: "PRIVATE_REPO_MISSING_INSTALLATION",
          errorMessage: "Private repository job lacks active GitHub App installation.",
          nowMs,
        });
        return { processed: true, status: "failed", job, reason: "missing_installation" };
      }

      const execResult = await deps.executePrJobFn({
        job,
        githubToken,
        owner: repo.owner,
        repo: repo.name,
        isPrivate: repo.isPrivate,
        budgetMs,
      });

      if (execResult.outcome === "reschedule") {
        const resched = await deps.store.rescheduleAnalysisJob({
          jobId: job.id,
          checkpointJson: execResult.checkpointJson,
          delayMs: 5_000,
          errorCode: "EXECUTION_BUDGET_RESCHEDULED",
          errorMessage: execResult.reason,
          nowMs,
        });
        return {
          processed: true,
          status: resched?.status === "failed" ? "failed" : "rescheduled",
          job: resched || job,
          reason: execResult.reason,
        };
      }

      await deps.store.completeAnalysisJob({
        jobId: job.id,
        checkpointJson: execResult.checkpointJson,
        nowMs,
      });
      if (job.deliveryId) {
        await deps.store.updateWebhookDeliveryStatus(job.deliveryId, "processed");
      }
      return { processed: true, status: "completed", job };
    } catch (err) {
      const resched = await deps.store.rescheduleAnalysisJob({
        jobId: job.id,
        delayMs: DEFAULT_JOB_RETRY_DELAY_MS,
        errorCode: "PR_JOB_TRANSIENT_ERROR",
        errorMessage: err instanceof Error ? err.message : "PR job failed unexpectedly.",
        nowMs,
      });
      if (resched?.status === "failed" && job.deliveryId) {
        await deps.store.updateWebhookDeliveryStatus(job.deliveryId, "failed");
      }
      return {
        processed: true,
        status: resched?.status === "failed" ? "failed" : "rescheduled",
        job: resched || job,
        reason: err instanceof Error ? err.message : "job_error",
      };
    } finally {
      if (postLockToken && activeLockToken) {
        await releaseJobLock(deps.redis, job.id, activeLockToken);
      }
    }
  } finally {
    if (preLockToken && jobId) {
      await releaseJobLock(deps.redis, jobId, preLockToken);
    }
  }
}
