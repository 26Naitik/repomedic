import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import { INDEX_ANALYZER_VERSION } from "../api/contracts.ts";
import { constantTimeEqualStrings } from "../auth/session.ts";
import { resolveEffectiveCronDeadlineMs } from "../config/platformLimits.ts";
import type { Phase4Store } from "../db/repositories.ts";
import {
  buildServerEvidenceBundle,
  type BuildServerEvidenceDeps,
} from "../evidence/builder.ts";
import {
  InstallationAccessError,
  type GitHubAppAdapter,
} from "../githubApp/appAuth.ts";
import type { RedisLike } from "../protection/redisProtection.ts";
import { executePrReviewJob, type PrReviewRunnerDeps } from "../prReview/diffAnalyzer.ts";
import { processAnalysisJob } from "../webhooks/jobQueue.ts";

export const DEFAULT_CRON_MAX_REPOS_PER_TICK = 3;
export const CRON_RESCAN_INTERVAL_MS = 23 * 60 * 60 * 1000; // daily cadence buffer
export const CRON_LOCK_KEY = "repomedic:cron:rescan:lock";

export class CronLockError extends Error {
  readonly code: "protection_unconfigured" | "protection_unavailable";
  readonly status = 503;

  constructor(
    message: string,
    code: "protection_unconfigured" | "protection_unavailable" = "protection_unavailable"
  ) {
    super(message);
    this.name = "CronLockError";
    this.code = code;
  }
}

export const RELEASE_CRON_LOCK_LUA = `-- RELEASE_CRON_LOCK
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export async function acquireCronLock(
  redis: RedisLike,
  ttlSeconds: number,
  lockKey = CRON_LOCK_KEY
): Promise<string | null> {
  const token = crypto.randomUUID();
  const res = await redis.set(lockKey, token, {
    nx: true,
    ex: Math.max(5, Math.trunc(ttlSeconds)),
  });
  return res === "OK" || res === true ? token : null;
}

export async function releaseCronLock(
  redis: RedisLike,
  token: string,
  lockKey = CRON_LOCK_KEY
): Promise<boolean> {
  try {
    const removed = await redis.eval(RELEASE_CRON_LOCK_LUA, [lockKey], [token]);
    return Number(removed) > 0;
  } catch {
    return false;
  }
}

export function verifyCronSecret(
  req: Pick<IncomingMessage, "headers">,
  env: Record<string, string | undefined> = process.env
): { authorized: true } | { authorized: false; status: number; code: string; message: string } {
  const expected = typeof env.CRON_SECRET === "string" ? env.CRON_SECRET.trim() : "";
  if (!expected || expected.length < 16) {
    return {
      authorized: false,
      status: 503,
      code: "cron_unconfigured",
      message: "CRON_SECRET (16+ chars) is not configured on the server.",
    };
  }
  const authHeader =
    typeof req.headers?.authorization === "string" ? req.headers.authorization.trim() : "";
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  if (!match || !constantTimeEqualStrings(match[1].trim(), expected)) {
    return {
      authorized: false,
      status: 401,
      code: "unauthorized",
      message: "Missing or invalid cron bearer secret.",
    };
  }
  return { authorized: true };
}

export interface CronRescanDeps {
  env?: Record<string, string | undefined>;
  store: Phase4Store;
  appAdapter: GitHubAppAdapter;
  redis?: RedisLike | null;
  lockTtlSeconds?: number;
  evidenceDeps?: BuildServerEvidenceDeps;
  fetchFn?: typeof globalThis.fetch;
  scanOsvFn?: PrReviewRunnerDeps["scanOsvFn"];
  publishFn?: PrReviewRunnerDeps["publishFn"];
  nowMs?: number;
  maxRepos?: number;
}

export interface CronTickSummary {
  processed: number;
  succeeded: number;
  skippedUnauthorized: number;
  stoppedByBudget: boolean;
  skippedByLock: boolean;
  jobsRecovered: number;
  retentionPruned: {
    deletedRunsCount: number;
    deletedChatSessionsCount: number;
    deletedWebhookDeliveriesCount?: number;
    deletedAnalysisJobsCount?: number;
    deletedLlmUsageCount?: number;
  } | null;
  deadlineMs: number;
  results: Array<{
    subscriptionId: string;
    repoKey: string;
    status: "completed" | "skipped_unauthorized" | "skipped_budget" | "failed";
    reason?: string;
  }>;
}

/**
 * Bounded Vercel Cron handler logic:
 * - Acquires a Redis NX lock with TTL to prevent duplicate concurrent execution.
 * - Enforces retention pruning (90d analysis history, 30d chat sessions).
 * - Processes at most `maxRepos` daily subscriptions within clamped `deadlineMs`.
 * - Strictly verifies active installation ownership & mints short-lived tokens for
 *   private repos (never bypassing authorization or OSV privacy policies).
 * - Runs deterministic-only diagnostic scans (never sends code to LLMs on cron).
 */
export async function runScheduledRescanTick(
  deps: CronRescanDeps
): Promise<CronTickSummary> {
  const env = deps.env || process.env;
  const startedAt = Date.now();
  const nowMs = deps.nowMs ?? startedAt;
  const deadlineResolution = resolveEffectiveCronDeadlineMs(env);
  const deadlineMs = deadlineResolution.effectiveDeadlineMs;

  const lockTtlSeconds =
    typeof deps.lockTtlSeconds === "number" && deps.lockTtlSeconds > 0
      ? Math.trunc(deps.lockTtlSeconds)
      : Math.max(15, Math.ceil(deadlineMs / 1000) + 10);

  if (!deps.redis) {
    throw new CronLockError(
      "Redis lock protection must be configured before running scheduled cron rescans.",
      "protection_unconfigured"
    );
  }

  let lockToken: string | null = null;
  try {
    lockToken = await acquireCronLock(deps.redis, lockTtlSeconds);
  } catch {
    throw new CronLockError(
      "Redis distributed lock service is temporarily unavailable.",
      "protection_unavailable"
    );
  }

  if (!lockToken) {
    return {
      processed: 0,
      succeeded: 0,
      skippedUnauthorized: 0,
      stoppedByBudget: false,
      skippedByLock: true,
      jobsRecovered: 0,
      retentionPruned: null,
      deadlineMs,
      results: [],
    };
  }

  try {
    const retentionPruned = await deps.store.pruneExpiredRetentionData(nowMs);

    const envMax = Number(env.CRON_MAX_REPOS_PER_TICK);
    const maxRepos =
      typeof deps.maxRepos === "number" && deps.maxRepos > 0
        ? Math.min(10, Math.trunc(deps.maxRepos))
        : Number.isFinite(envMax) && envMax > 0
          ? Math.min(10, Math.trunc(envMax))
          : DEFAULT_CRON_MAX_REPOS_PER_TICK;

    const due = await deps.store.listDueScheduledSubscriptions(
      maxRepos,
      nowMs - CRON_RESCAN_INTERVAL_MS
    );

    const summary: CronTickSummary = {
      processed: 0,
      succeeded: 0,
      skippedUnauthorized: 0,
      stoppedByBudget: false,
      skippedByLock: false,
      jobsRecovered: 0,
      retentionPruned,
      deadlineMs,
      results: [],
    };

  for (const item of due) {
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs >= deadlineMs) {
      summary.stoppedByBudget = true;
      summary.results.push({
        subscriptionId: item.subscription.id,
        repoKey: `${item.repository.owner}/${item.repository.name}`,
        status: "skipped_budget",
        reason: "cron_execution_budget_reached",
      });
      continue;
    }

    summary.processed += 1;
    const repoKey = `${item.repository.owner}/${item.repository.name}`;
    const repoUrl = `https://github.com/${repoKey}`;

    let githubToken: string | null =
      typeof env.GITHUB_SERVER_TOKEN === "string" && env.GITHUB_SERVER_TOKEN.trim()
        ? env.GITHUB_SERVER_TOKEN.trim()
        : null;

    if (item.repository.isPrivate) {
      // Never bypass authorization for private repositories on cron!
      const auth = await deps.store.getAuthorizedInstallationForRepo(
        item.user.id,
        item.repository.owner,
        item.repository.name
      );
      if (!auth || !deps.appAdapter.isConfigured()) {
        // Record cooldown backoff so detached/unauthorized subscriptions do not
        // repeatedly occupy the bounded cron batch ahead of healthy subscriptions.
        await deps.store.markSubscriptionScanned(item.subscription.id, nowMs).catch(() => {});
        summary.skippedUnauthorized += 1;
        summary.results.push({
          subscriptionId: item.subscription.id,
          repoKey,
          status: "skipped_unauthorized",
          reason: "missing_or_inactive_installation",
        });
        continue;
      }

      try {
        const minted = await deps.appAdapter.mintInstallationToken(
          auth.installation.installationId
        );
        githubToken = minted.token;
      } catch (err) {
        if (err instanceof InstallationAccessError) {
          if (err.code === "installation_suspended") {
            await deps.store.markInstallationStatus(auth.installation.installationId, {
              suspendedAt: new Date(nowMs),
            });
          } else if (err.code === "installation_revoked") {
            await deps.store.markInstallationStatus(auth.installation.installationId, {
              revokedAt: new Date(nowMs),
            });
          }
        }
        await deps.store.markSubscriptionScanned(item.subscription.id, nowMs).catch(() => {});
        summary.skippedUnauthorized += 1;
        summary.results.push({
          subscriptionId: item.subscription.id,
          repoKey,
          status: "skipped_unauthorized",
          reason: err instanceof InstallationAccessError ? err.code : "token_mint_failed",
        });
        continue;
      }
    }

    const allowOsv = Boolean(item.user.osvLookupConsent) && Boolean(item.subscription.allowOsvLookup);
    const remainingBudget = Math.max(500, deadlineMs - (Date.now() - startedAt));
    const abortCtrl = new AbortController();
    const timer = setTimeout(() => abortCtrl.abort(), remainingBudget);

    try {
      const { bundle, analysis } = await buildServerEvidenceBundle(repoUrl, {
        githubToken,
        allowPrivateAuthorized: item.repository.isPrivate,
        allowOsvLookup: allowOsv,
        allowScorecard: !item.repository.isPrivate,
        signal: abortCtrl.signal,
        nowMs,
        deps: deps.evidenceDeps,
      });

      const acquired = await deps.store.acquireOrReuseAnalysisRun({
        repositoryId: item.repository.id,
        commitSha: bundle.resolvedCommitSha || item.repository.defaultBranch || "head",
        scoringVersion: `v${bundle.scoringVersion}`,
        analyzerVersion: INDEX_ANALYZER_VERSION,
        isPrivate: item.repository.isPrivate,
        triggeredByUserId: item.user.id,
        bypassCache: true,
        nowMs,
      });

      if (acquired.action === "acquired") {
        await deps.store.finalizeAnalysisRun({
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
            cronTriggered: true,
            scoreStatus: analysis.scoreStatus || {},
          },
          partialReasons: analysis.fileTreeState === "truncated" ? ["truncated_file_tree"] : [],
          symbols: [],
          findingsList: [],
          nowMs,
        });
      }

      await deps.store.markSubscriptionScanned(item.subscription.id, nowMs);
      summary.succeeded += 1;
      summary.results.push({
        subscriptionId: item.subscription.id,
        repoKey,
        status: "completed",
      });
    } catch (err) {
      summary.results.push({
        subscriptionId: item.subscription.id,
        repoKey,
        status: "failed",
        reason: err instanceof Error ? err.message.slice(0, 120) : "cron_scan_failed",
      });
    } finally {
      clearTimeout(timer);
    }
  }

    // Daily fallback sweep (Vercel Hobby runs `0 3 * * *`, NOT near-real-time recovery):
    // picks up up to 2 queued/stale-leased PR jobs within remaining cron deadline budget.
    if (Date.now() - startedAt < deadlineMs - 2_000) {
      const recoverable = await deps.store.listRecoverableAnalysisJobs(2, nowMs);
      for (const job of recoverable) {
        const remaining = deadlineMs - (Date.now() - startedAt);
        if (remaining < 1_500) {
          summary.stoppedByBudget = true;
          break;
        }
        const jobRes = await processAnalysisJob(job.id, {
          store: deps.store,
          redis: deps.redis,
          appAdapter: deps.appAdapter,
          budgetMs: Math.min(6_500, remaining),
          nowMs,
          executePrJobFn: (ctx) =>
            executePrReviewJob(ctx, {
              env,
              store: deps.store,
              redis: deps.redis!,
              fetchFn: deps.fetchFn,
              scanOsvFn: deps.scanOsvFn,
              publishFn: deps.publishFn,
              nowMs,
            }),
        });
        if (jobRes.processed) {
          summary.jobsRecovered += 1;
        }
      }
    }

    return summary;
  } finally {
    if (deps.redis && lockToken) {
      await releaseCronLock(deps.redis, lockToken);
    }
  }
}
