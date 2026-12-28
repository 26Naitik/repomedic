import crypto from "node:crypto";
import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, lt, lte, ne, notExists, notInArray, or, sql } from "drizzle-orm";

export const DEFAULT_PR_CLAIM_LEASE_MS = 75_000;
export const MIN_PR_CLAIM_LEASE_MS = 60_000;
export const MAX_PR_CLAIM_LEASE_MS = 90_000;

function normalizePrClaimLeaseMs(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_PR_CLAIM_LEASE_MS;
  return Math.max(MIN_PR_CLAIM_LEASE_MS, Math.min(MAX_PR_CLAIM_LEASE_MS, Math.floor(raw)));
}
import type { StaticFinding, StaticSymbol } from "../api/contracts.ts";
import type { DrizzleDb } from "./client.ts";
import {
  analysisJobs,
  analysisRuns,
  chatMessages,
  chatSessions,
  findings,
  fixSuggestions,
  githubInstallations,
  indexSymbols,
  installationRepositories,
  llmUsage,
  repoSubscriptions,
  repositories,
  userInstallations,
  userSessions,
  users,
  webhookDeliveries,
} from "./schema.ts";

export const RETENTION_POLICY = {
  maxSnapshotsPerRepo: 50,
  historyRetentionDays: 90,
  chatRetentionDays: 30,
  webhookDeliveryRetentionDays: 30,
  analysisJobRetentionDays: 30,
  llmUsageRetentionDays: 90,
  defaultBatchLimit: 200,
  maxBatchLimit: 200,
};

export function normalizeRetentionBatchLimit(batchLimit?: number): number {
  if (typeof batchLimit !== "number" || !Number.isFinite(batchLimit)) {
    return RETENTION_POLICY.defaultBatchLimit;
  }
  return Math.max(
    1,
    Math.min(RETENTION_POLICY.maxBatchLimit, Math.trunc(batchLimit))
  );
}

export interface WebhookDeliveryRecord {
  deliveryId: string;
  installationId: number | null;
  eventType: string;
  status: "accepted" | "processed" | "ignored" | "failed";
  receivedAt: Date;
}

export interface AnalysisJobRecord {
  id: string;
  deliveryId: string | null;
  repositoryId: string;
  installationId: number | null;
  jobType: "pr_review" | "repo_rescan";
  commitSha: string;
  baseSha: string | null;
  prNumber: number | null;
  status: "queued" | "running" | "completed" | "failed" | "superseded";
  attempts: number;
  maxAttempts: number;
  checkpointJson: Record<string, unknown>;
  errorCode: string | null;
  errorMessage: string | null;
  heartbeatAt: Date | null;
  leaseExpiresAt: Date | null;
  nextRetryAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
}

export interface PublicBadgeSummary {
  status: "available" | "unavailable_or_private";
  repoName?: string;
  healthScore?: number | null;
  riskScore?: number | null;
  securityScore?: number | null;
  scoringVersion?: string;
  runStatus?: string;
  coveragePct?: number | null;
  analyzedAt?: string;
}

export interface RepoAutomationPolicy {
  isPrivate: boolean;
  aiAllowed: boolean;
  allowOsvLookup: boolean;
  deterministicOnly: boolean;
}

export interface RepositoryRecord {
  id: string;
  githubRepoId: number | null;
  owner: string;
  name: string;
  isPrivate: boolean;
  defaultBranch: string | null;
}

export interface AnalysisRunRecord {
  id: string;
  repositoryId: string;
  commitSha: string;
  scoringVersion: string;
  analyzerVersion: string;
  status: "queued" | "running" | "completed" | "partial" | "superseded" | "failed";
  attemptCount: number;
  isPrivate: boolean;
  triggeredByUserId: string | null;
  healthScore: number | null;
  riskScore: number | null;
  securityScore: number | null;
  osvSummaryJson: Record<string, unknown>;
  metricsJson: Record<string, unknown>;
  partialReasons: string[];
  errorCode: string | null;
  errorMessage: string | null;
  leaseExpiresAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
}

export interface UserRecord {
  id: string;
  githubUserId: number;
  login: string;
  aiCodeConsent: boolean;
  osvLookupConsent: boolean;
  deterministicOnly: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserSessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  encryptedOauthToken: string | null;
  oauthTokenUpdatedAt: Date | null;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
}

export type FixFindingKind = "osv_upgrade" | "secret_env_extract";
export type FixEvidenceLevel = "VERIFIED" | "STATIC";
export type FixSuggestionStatus =
  | "suggested"
  | "pr_opening"
  | "pr_opened"
  | "ci_pending"
  | "ci_passed"
  | "ci_failed"
  | "merged"
  | "closed_unmerged"
  | "superseded"
  | "failed";

export interface FixSuggestionRecord {
  id: string;
  repositoryId: string;
  userId: string;
  installationId: number | null;
  analysisRunId: string | null;
  findingKind: FixFindingKind;
  evidenceId: string;
  evidenceLevel: FixEvidenceLevel;
  targetBranch: string;
  baseCommitSha: string;
  filePath: string;
  title: string;
  rationale: string;
  diffPatch: string;
  metadataJson: Record<string, unknown>;
  status: FixSuggestionStatus;
  headBranch: string | null;
  prNumber: number | null;
  prUrl: string | null;
  headSha: string | null;
  ciConclusion: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  prLeaseExpiresAt: Date | null;
  mergedAt: Date | null;
  closedAt: Date | null;
  lastEventAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface GitHubInstallationRecord {
  id: string;
  installationId: number;
  accountId: number;
  accountType: string;
  accountLogin: string;
  permissionsJson: Record<string, unknown>;
  suspendedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

export interface RepoSubscriptionRecord {
  id: string;
  userId: string;
  repositoryId: string;
  installationId: string | null;
  deterministicOnly: boolean;
  allowOsvLookup: boolean;
  cadence: "daily" | "manual";
  lastScannedAt: Date | null;
  createdAt: Date;
}

export interface FindingRecord {
  id: string;
  analysisRunId: string;
  evidenceId: string;
  source: string;
  evidenceLevel: "VERIFIED" | "STATIC" | "HEURISTIC" | "AI_HYPOTHESIS";
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO";
  title: string;
  filePath: string | null;
  startLine: number | null;
  endLine: number | null;
  metadataJson: Record<string, unknown>;
  aiTriageJson: Record<string, unknown> | null;
}

export interface ChatSessionRecord {
  id: string;
  analysisRunId: string;
  userId?: string | null;
  anonTokenHash: string;
  model: string | null;
  promptVersion: string | null;
  turnCount: number;
  tokensUsed: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ChatMessageRecord {
  id: string;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  citationsJson: Array<Record<string, unknown>>;
  createdAt: Date;
}

export interface LlmUsageInput {
  invocationId: string;
  analysisRunId?: string | null;
  chatSessionId?: string | null;
  feature: "explain_plan" | "ask_chat" | "triage";
  model: string;
  promptVersion: string;
  inputTokens: number;
  outputTokens: number;
  costMicrodollars: number;
  latencyMs: number;
}

export interface AcquireRunResult {
  action: "acquired" | "reused" | "in_flight";
  run: AnalysisRunRecord;
}

export interface Phase4Store {
  upsertRepository(input: {
    githubRepoId?: number | null;
    owner: string;
    name: string;
    isPrivate?: boolean;
    defaultBranch?: string | null;
  }): Promise<RepositoryRecord>;

  acquireOrReuseAnalysisRun(input: {
    repositoryId: string;
    commitSha: string;
    scoringVersion: string;
    analyzerVersion: string;
    isPrivate?: boolean;
    triggeredByUserId?: string | null;
    bypassCache?: boolean;
    leaseDurationMs?: number;
    nowMs?: number;
  }): Promise<AcquireRunResult>;

  finalizeAnalysisRun(input: {
    runId: string;
    status: "completed" | "partial";
    healthScore?: number | null;
    riskScore?: number | null;
    securityScore?: number | null;
    osvSummaryJson?: Record<string, unknown>;
    metricsJson: Record<string, unknown>;
    partialReasons: string[];
    symbols: StaticSymbol[];
    findingsList: StaticFinding[];
    nowMs?: number;
  }): Promise<AnalysisRunRecord>;

  failAnalysisRun(input: {
    runId: string;
    errorCode: string;
    errorMessage: string;
    nowMs?: number;
  }): Promise<void>;

  getLatestUsableRun(input: {
    repositoryId: string;
    commitSha: string;
    scoringVersion?: string;
    analyzerVersion?: string;
    userId?: string | null;
  }): Promise<AnalysisRunRecord | null>;

  searchSymbolsInRun(
    analysisRunId: string,
    query: string,
    limit?: number
  ): Promise<StaticSymbol[]>;

  getFindingsInRun(
    analysisRunId: string,
    filePath?: string | null
  ): Promise<FindingRecord[]>;

  getFindingByEvidenceId(
    analysisRunId: string,
    evidenceId: string
  ): Promise<FindingRecord | null>;

  saveFindingTriage(
    analysisRunId: string,
    evidenceId: string,
    triageJson: Record<string, unknown>
  ): Promise<boolean>;

  createChatSession(input: {
    analysisRunId: string;
    userId?: string | null;
    anonTokenHash: string;
    model: string | null;
    promptVersion: string;
  }): Promise<ChatSessionRecord>;

  verifyAndLoadChatSession(
    sessionId: string,
    sessionToken: string
  ): Promise<ChatSessionRecord | null>;

  getRecentMessages(sessionId: string, limit?: number): Promise<ChatMessageRecord[]>;

  appendChatTurn(input: {
    sessionId: string;
    userContent: string;
    assistantContent: string;
    citationsJson: Array<Record<string, unknown>>;
    tokensDelta: number;
    model: string;
    promptVersion: string;
  }): Promise<{ turnCount: number; tokensUsed: number }>;

  upsertLlmUsage(input: LlmUsageInput & { userId?: string | null }): Promise<void>;

  // Phase 5 — Users, Sessions, GitHub App Installations, History & Deletion
  upsertUser(input: { githubUserId: number; login: string }): Promise<UserRecord>;
  getUserById(userId: string): Promise<UserRecord | null>;
  updateUserPrivacyPreferences(
    userId: string,
    prefs: {
      aiCodeConsent?: boolean;
      osvLookupConsent?: boolean;
      deterministicOnly?: boolean;
    }
  ): Promise<UserRecord | null>;

  createUserSession(input: {
    id?: string;
    userId: string;
    tokenHash: string;
    encryptedOauthToken?: string | null;
    oauthTokenUpdatedAt?: Date | null;
    expiresAt: Date;
  }): Promise<UserSessionRecord>;
  getActiveUserSession(
    sessionId: string,
    tokenHash: string,
    nowMs?: number
  ): Promise<{ session: UserSessionRecord; user: UserRecord } | null>;
  revokeUserSession(sessionId: string): Promise<void>;
  revokeAllUserSessions(userId: string): Promise<void>;

  syncUserInstallations(
    userId: string,
    installations: Array<{
      installationId: number;
      accountId: number;
      accountType: "User" | "Organization";
      accountLogin: string;
      permissions: Record<string, string>;
      suspendedAt: Date | null;
      repositories: Array<{
        githubRepoId: number;
        owner: string;
        name: string;
        isPrivate: boolean;
        defaultBranch: string | null;
      }>;
    }>,
    options?: { complete?: boolean }
  ): Promise<Array<{ installation: GitHubInstallationRecord; repositories: RepositoryRecord[] }>>;

  listUserInstallations(
    userId: string
  ): Promise<Array<{ installation: GitHubInstallationRecord; repositories: RepositoryRecord[] }>>;

  getAuthorizedInstallationForRepo(
    userId: string,
    owner: string,
    name: string
  ): Promise<{ installation: GitHubInstallationRecord; repository: RepositoryRecord } | null>;

  markInstallationStatus(
    installationId: number,
    status: { suspendedAt?: Date | null; revokedAt?: Date | null }
  ): Promise<void>;

  upsertRepoSubscription(input: {
    userId: string;
    repositoryId: string;
    installationId?: string | null;
    deterministicOnly: boolean;
    allowOsvLookup: boolean;
    cadence: "daily" | "manual";
  }): Promise<RepoSubscriptionRecord>;

  listDueScheduledSubscriptions(
    limit: number,
    cutoffMs: number
  ): Promise<
    Array<{
      subscription: RepoSubscriptionRecord;
      user: UserRecord;
      repository: RepositoryRecord;
      installation: GitHubInstallationRecord | null;
    }>
  >;
  markSubscriptionScanned(subscriptionId: string, nowMs: number): Promise<void>;

  getRepoHistorySnapshots(input: {
    owner: string;
    name: string;
    userId?: string | null;
    limit?: number;
  }): Promise<Array<{ run: AnalysisRunRecord; findings: FindingRecord[] }>>;

  deleteRepositoryHistoryForUser(
    userId: string,
    owner: string,
    name: string
  ): Promise<{ deletedRunsCount: number }>;

  deleteAllUserAccountData(userId: string): Promise<{ deletedRunsCount: number }>;

  pruneExpiredRetentionData(
    nowMs?: number,
    batchLimit?: number
  ): Promise<{
    deletedRunsCount: number;
    deletedChatSessionsCount: number;
    deletedWebhookDeliveriesCount?: number;
    deletedAnalysisJobsCount?: number;
    deletedLlmUsageCount?: number;
  }>;

  // Phase 6 — Webhooks, Durable Jobs, Badges & Automation Policy
  recordWebhookDeliveryIfNew(input: {
    deliveryId: string;
    installationId: number | null;
    eventType: string;
    status: WebhookDeliveryRecord["status"];
    nowMs?: number;
  }): Promise<{ inserted: boolean; record: WebhookDeliveryRecord | null }>;

  reclaimWebhookDelivery(
    deliveryId: string,
    nowMs?: number,
    staleAcceptedAgeMs?: number
  ): Promise<{ reclaimed: boolean; record: WebhookDeliveryRecord | null }>;

  updateWebhookDeliveryStatus(
    deliveryId: string,
    status: WebhookDeliveryRecord["status"]
  ): Promise<void>;

  getAnalysisJobByDeliveryId(deliveryId: string): Promise<AnalysisJobRecord | null>;

  applyInstallationWebhookEvent(input: {
    action: string;
    installationId: number;
    accountId?: number;
    accountType?: "User" | "Organization";
    accountLogin?: string;
    permissions?: Record<string, string>;
    suspendedAt?: Date | null;
    revokedAt?: Date | null;
    repositoriesAdded?: Array<{
      githubRepoId: number;
      owner: string;
      name: string;
      isPrivate: boolean;
      defaultBranch: string | null;
    }>;
    repositoriesRemoved?: Array<{
      githubRepoId: number;
      owner: string;
      name: string;
    }>;
  }): Promise<void>;

  getInstallationByGitHubId(
    installationId: number
  ): Promise<GitHubInstallationRecord | null>;

  enqueueAnalysisJob(input: {
    deliveryId: string | null;
    repositoryId: string;
    installationId: number | null;
    jobType?: "pr_review" | "repo_rescan";
    commitSha: string;
    baseSha?: string | null;
    prNumber?: number | null;
    maxAttempts?: number;
    nowMs?: number;
  }): Promise<{ action: "enqueued" | "duplicate"; job: AnalysisJobRecord }>;

  getAnalysisJobById(jobId: string): Promise<AnalysisJobRecord | null>;

  getRepositoryById(repositoryId: string): Promise<RepositoryRecord | null>;

  claimAnalysisJob(input: {
    jobId?: string;
    leaseDurationMs?: number;
    nowMs?: number;
  }): Promise<
    | { claimed: true; job: AnalysisJobRecord }
    | { claimed: false; reason: "not_found" | "not_due_or_busy" | "exhausted" | "terminal" }
  >;

  heartbeatAnalysisJob(input: {
    jobId: string;
    leaseDurationMs?: number;
    checkpointJson?: Record<string, unknown>;
    nowMs?: number;
  }): Promise<void>;

  rescheduleAnalysisJob(input: {
    jobId: string;
    checkpointJson?: Record<string, unknown>;
    delayMs?: number;
    errorCode?: string | null;
    errorMessage?: string | null;
    nowMs?: number;
  }): Promise<AnalysisJobRecord | null>;

  completeAnalysisJob(input: {
    jobId: string;
    checkpointJson?: Record<string, unknown>;
    nowMs?: number;
  }): Promise<void>;

  failAnalysisJob(input: {
    jobId: string;
    errorCode: string;
    errorMessage: string;
    checkpointJson?: Record<string, unknown>;
    nowMs?: number;
  }): Promise<void>;

  listRecoverableAnalysisJobs(limit: number, nowMs?: number): Promise<AnalysisJobRecord[]>;

  isLatestPrJob(jobId: string): Promise<boolean>;

  getRepoAutomationPolicy(
    repositoryId: string,
    installationId: number | null
  ): Promise<RepoAutomationPolicy>;

  getPublicBadgeSummary(owner: string, name: string): Promise<PublicBadgeSummary>;

  // Phase 7 — Deterministic Fix Suggestions & Tracked PR Outcomes
  upsertFixSuggestion(input: {
    repositoryId: string;
    userId: string;
    installationId?: number | null;
    analysisRunId?: string | null;
    findingKind: FixFindingKind;
    evidenceId: string;
    evidenceLevel: FixEvidenceLevel;
    targetBranch: string;
    baseCommitSha: string;
    filePath: string;
    title: string;
    rationale: string;
    diffPatch: string;
    metadataJson: Record<string, unknown>;
    nowMs?: number;
  }): Promise<{ action: "created" | "existing"; suggestion: FixSuggestionRecord }>;

  getFixSuggestionById(id: string): Promise<FixSuggestionRecord | null>;

  listFixSuggestionsByRepo(
    repositoryId: string,
    userId: string,
    limit?: number
  ): Promise<FixSuggestionRecord[]>;

  claimFixSuggestionForPr(input: {
    id: string;
    userId: string;
    headBranch: string;
    leaseDurationMs?: number;
    nowMs?: number;
  }): Promise<{ claimed: boolean; suggestion: FixSuggestionRecord | null; reason?: string }>;

  updateFixSuggestionPrResult(input: {
    id: string;
    status: FixSuggestionStatus;
    headBranch?: string | null;
    prNumber?: number | null;
    prUrl?: string | null;
    headSha?: string | null;
    ciConclusion?: string | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    mergedAt?: Date | null;
    closedAt?: Date | null;
    lastEventAt?: Date | null;
    nowMs?: number;
  }): Promise<FixSuggestionRecord | null>;

  markFixSuggestionSuperseded(
    id: string,
    errorCode: string,
    errorMessage: string,
    nowMs?: number
  ): Promise<void>;

  updateFixOutcomeFromWebhook(input: {
    repositoryId: string;
    prNumber?: number | null;
    headBranch?: string | null;
    headSha?: string | null;
    outcome: "merged" | "closed_unmerged" | "ci_passed" | "ci_failed" | "ci_pending";
    ciConclusion?: string | null;
    isCompleteReevaluation?: boolean;
    eventAtMs: number;
  }): Promise<number>;
}

export function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token.trim()).digest("hex");
}

export function verifySessionTokenHash(expectedHashHex: string, rawToken: string): boolean {
  if (!expectedHashHex || !rawToken || rawToken.trim().length < 16) {
    return false;
  }
  const actualHashHex = hashSessionToken(rawToken);
  const a = Buffer.from(expectedHashHex, "utf8");
  const b = Buffer.from(actualHashHex, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const MAX_DB_SYMBOLS_PER_RUN = 10_000;
const SYMBOL_INSERT_CHUNK = 500;

export function createDrizzlePhase4Store(db: DrizzleDb): Phase4Store {
  return {
    async upsertRepository(input) {
      const owner = input.owner.toLowerCase();
      const name = input.name.toLowerCase();
      const isPrivate = Boolean(input.isPrivate);
      const defaultBranch = input.defaultBranch || null;

      if (typeof input.githubRepoId === "number" && Number.isFinite(input.githubRepoId)) {
        const [row] = await db
          .insert(repositories)
          .values({
            githubRepoId: input.githubRepoId,
            owner,
            name,
            isPrivate,
            defaultBranch,
          })
          .onConflictDoUpdate({
            target: repositories.githubRepoId,
            set: {
              owner,
              name,
              isPrivate,
              defaultBranch,
              updatedAt: new Date(),
            },
          })
          .returning();
        return row as RepositoryRecord;
      }

      const [existing] = await db
        .select()
        .from(repositories)
        .where(and(eq(repositories.owner, owner), eq(repositories.name, name)))
        .limit(1);

      if (existing) {
        return existing as RepositoryRecord;
      }

      const [inserted] = await db
        .insert(repositories)
        .values({
          githubRepoId: null,
          owner,
          name,
          isPrivate,
          defaultBranch,
        })
        .onConflictDoNothing()
        .returning();

      if (inserted) return inserted as RepositoryRecord;

      const [raced] = await db
        .select()
        .from(repositories)
        .where(and(eq(repositories.owner, owner), eq(repositories.name, name)))
        .limit(1);
      return raced as RepositoryRecord;
    },

    async acquireOrReuseAnalysisRun(input) {
      const nowMs = input.nowMs ?? Date.now();
      const now = new Date(nowMs);
      const leaseMs = input.leaseDurationMs ?? 30_000;
      const leaseExpiresAt = new Date(nowMs + leaseMs);

      const priorConditions = [
        eq(analysisRuns.repositoryId, input.repositoryId),
        eq(analysisRuns.commitSha, input.commitSha),
        eq(analysisRuns.scoringVersion, input.scoringVersion),
        eq(analysisRuns.analyzerVersion, input.analyzerVersion),
      ];
      if (input.isPrivate) {
        priorConditions.push(eq(analysisRuns.isPrivate, true));
        if (input.triggeredByUserId) {
          priorConditions.push(eq(analysisRuns.triggeredByUserId, input.triggeredByUserId));
        } else {
          priorConditions.push(sql`1 = 0`);
        }
      } else {
        priorConditions.push(eq(analysisRuns.isPrivate, false));
      }

      const priorRuns = await db
        .select()
        .from(analysisRuns)
        .where(and(...priorConditions))
        .orderBy(desc(analysisRuns.attemptCount));

      const maxAttempt = priorRuns.reduce((m, r) => Math.max(m, r.attemptCount), 0);
      const active = priorRuns.find((r) =>
        ["queued", "running", "completed", "partial"].includes(r.status)
      );

      if (active) {
        if (!input.bypassCache && (active.status === "completed" || active.status === "partial")) {
          return { action: "reused", run: active as AnalysisRunRecord };
        }
        if (active.status === "queued" || active.status === "running") {
          const leaseEndMs = active.leaseExpiresAt ? active.leaseExpiresAt.getTime() : 0;
          if (leaseEndMs > nowMs) {
            return { action: "in_flight", run: active as AnalysisRunRecord };
          }
          // Recover expired lease safely before spawning new attempt
          await db
            .update(analysisRuns)
            .set({
              status: "failed",
              errorCode: "LEASE_EXPIRED",
              errorMessage: "Previous indexing lease expired cleanly before completion.",
              completedAt: now,
            })
            .where(
              and(
                eq(analysisRuns.id, active.id),
                inArray(analysisRuns.status, ["queued", "running"])
              )
            );
        } else if (input.bypassCache && (active.status === "completed" || active.status === "partial")) {
          // Supersede completed/partial run while preserving immutable audit rows & chat FKs
          await db
            .update(analysisRuns)
            .set({ status: "superseded" })
            .where(
              and(
                eq(analysisRuns.id, active.id),
                inArray(analysisRuns.status, ["completed", "partial"])
              )
            );
        }
      }

      const [inserted] = await db
        .insert(analysisRuns)
        .values({
          repositoryId: input.repositoryId,
          commitSha: input.commitSha,
          scoringVersion: input.scoringVersion,
          analyzerVersion: input.analyzerVersion,
          status: "running",
          attemptCount: maxAttempt + 1,
          isPrivate: Boolean(input.isPrivate),
          triggeredByUserId: input.triggeredByUserId ?? null,
          startedAt: now,
          heartbeatAt: now,
          leaseExpiresAt,
        })
        .onConflictDoNothing()
        .returning();

      if (inserted) {
        return { action: "acquired", run: inserted as AnalysisRunRecord };
      }

      const [raced] = await db
        .select()
        .from(analysisRuns)
        .where(
          and(
            ...priorConditions,
            inArray(analysisRuns.status, ["queued", "running", "completed", "partial"])
          )
        )
        .limit(1);

      if (raced && (raced.status === "completed" || raced.status === "partial")) {
        return { action: "reused", run: raced as AnalysisRunRecord };
      }
      return { action: "in_flight", run: raced as AnalysisRunRecord };
    },

    async finalizeAnalysisRun(input) {
      const now = new Date(input.nowMs ?? Date.now());
      try {
        // Idempotent cleanup of prior partial symbols for this attempt before re-inserting
        await db.delete(indexSymbols).where(eq(indexSymbols.analysisRunId, input.runId));

        const cappedSymbols = input.symbols.slice(0, MAX_DB_SYMBOLS_PER_RUN);
        for (let i = 0; i < cappedSymbols.length; i += SYMBOL_INSERT_CHUNK) {
          const slice = cappedSymbols.slice(i, i + SYMBOL_INSERT_CHUNK);
          await db.insert(indexSymbols).values(
            slice.map((s) => ({
              analysisRunId: input.runId,
              name: s.name,
              kind: s.kind,
              filePath: s.filePath,
              startLine: s.startLine,
              endLine: s.endLine,
              complexity: s.complexity,
            }))
          );
        }

        if (input.findingsList.length > 0) {
          await db
            .insert(findings)
            .values(
              input.findingsList.map((f) => ({
                analysisRunId: input.runId,
                evidenceId: f.id,
                source: f.source,
                evidenceLevel: f.evidenceLevel,
                severity: f.severity,
                title: f.title,
                filePath: f.filePath,
                startLine: f.startLine,
                endLine: f.endLine,
                metadataJson: {
                  ruleId: f.ruleId,
                  maskedSnippet: f.maskedSnippet,
                },
                aiTriageJson: null,
              }))
            )
            .onConflictDoNothing();
        }

        const [updated] = await db
          .update(analysisRuns)
          .set({
            status: input.status,
            healthScore: input.healthScore ?? null,
            riskScore: input.riskScore ?? null,
            securityScore: input.securityScore ?? null,
            osvSummaryJson: input.osvSummaryJson ?? {},
            metricsJson: input.metricsJson,
            partialReasons: input.partialReasons,
            heartbeatAt: now,
            completedAt: now,
          })
          .where(eq(analysisRuns.id, input.runId))
          .returning();

        // Enforce per-repository snapshot cap cleanly scoped per tenant/visibility
        if (updated) {
          const scopeConds = [
            eq(analysisRuns.repositoryId, updated.repositoryId),
            inArray(analysisRuns.status, ["completed", "partial"]),
            updated.isPrivate && updated.triggeredByUserId
              ? and(
                  eq(analysisRuns.isPrivate, true),
                  eq(analysisRuns.triggeredByUserId, updated.triggeredByUserId)
                )
              : eq(analysisRuns.isPrivate, false),
          ];
          const surplus = await db
            .select({ id: analysisRuns.id })
            .from(analysisRuns)
            .where(and(...scopeConds))
            .orderBy(desc(analysisRuns.createdAt))
            .offset(RETENTION_POLICY.maxSnapshotsPerRepo)
            .limit(100);
          if (surplus.length > 0) {
            await db
              .delete(analysisRuns)
              .where(inArray(analysisRuns.id, surplus.map((s) => s.id)))
              .catch(() => {});
          }
        }

        return updated as AnalysisRunRecord;
      } catch (err) {
        // Neon HTTP is stateless (no multi-statement transactions): roll back partial
        // artifacts and release idx_runs_active_cache_key immediately on failure.
        await db.delete(indexSymbols).where(eq(indexSymbols.analysisRunId, input.runId)).catch(() => {});
        await db.delete(findings).where(eq(findings.analysisRunId, input.runId)).catch(() => {});
        await db
          .update(analysisRuns)
          .set({
            status: "failed",
            errorCode: "FINALIZE_FAILED",
            errorMessage:
              err instanceof Error ? err.message.slice(0, 400) : "Finalization failed",
            completedAt: now,
          })
          .where(eq(analysisRuns.id, input.runId))
          .catch(() => {});
        throw err;
      }
    },

    async failAnalysisRun(input) {
      const now = new Date(input.nowMs ?? Date.now());
      await db
        .update(analysisRuns)
        .set({
          status: "failed",
          errorCode: input.errorCode,
          errorMessage: input.errorMessage.slice(0, 400),
          completedAt: now,
        })
        .where(eq(analysisRuns.id, input.runId));
    },

    async getLatestUsableRun(input) {
      const conditions = [
        eq(analysisRuns.repositoryId, input.repositoryId),
        eq(analysisRuns.commitSha, input.commitSha),
        inArray(analysisRuns.status, ["completed", "partial"]),
        input.userId
          ? sql`(${analysisRuns.isPrivate} = false OR ${analysisRuns.triggeredByUserId} = ${input.userId})`
          : eq(analysisRuns.isPrivate, false),
      ];
      if (input.scoringVersion) {
        conditions.push(eq(analysisRuns.scoringVersion, input.scoringVersion));
      }
      if (input.analyzerVersion) {
        conditions.push(eq(analysisRuns.analyzerVersion, input.analyzerVersion));
      }
      const [row] = await db
        .select()
        .from(analysisRuns)
        .where(and(...conditions))
        .orderBy(desc(analysisRuns.createdAt))
        .limit(1);
      return (row as AnalysisRunRecord) || null;
    },

    async searchSymbolsInRun(analysisRunId, query, limit = 30) {
      const clean = query.trim();
      if (!clean) return [];
      const rows = await db
        .select()
        .from(indexSymbols)
        .where(
          and(
            eq(indexSymbols.analysisRunId, analysisRunId),
            ilike(indexSymbols.name, `%${clean}%`)
          )
        )
        .limit(Math.max(1, Math.min(50, limit)));

      return rows.map((r) => ({
        name: r.name,
        kind: r.kind as StaticSymbol["kind"],
        filePath: r.filePath,
        startLine: r.startLine,
        endLine: r.endLine,
        complexity: r.complexity,
      }));
    },

    async getFindingsInRun(analysisRunId, filePath) {
      const rows = await db
        .select()
        .from(findings)
        .where(
          filePath
            ? and(eq(findings.analysisRunId, analysisRunId), eq(findings.filePath, filePath))
            : eq(findings.analysisRunId, analysisRunId)
        )
        .limit(100);
      return rows as FindingRecord[];
    },

    async getFindingByEvidenceId(analysisRunId, evidenceId) {
      const [row] = await db
        .select()
        .from(findings)
        .where(
          and(eq(findings.analysisRunId, analysisRunId), eq(findings.evidenceId, evidenceId))
        )
        .limit(1);
      return (row as FindingRecord) || null;
    },

    async saveFindingTriage(analysisRunId, evidenceId, triageJson) {
      // Strictly updates ONLY aiTriageJson; original STATIC fields are immutable
      const updated = await db
        .update(findings)
        .set({ aiTriageJson: triageJson })
        .where(
          and(eq(findings.analysisRunId, analysisRunId), eq(findings.evidenceId, evidenceId))
        )
        .returning({ id: findings.id });
      return updated.length > 0;
    },

    async createChatSession(input) {
      const [row] = await db
        .insert(chatSessions)
        .values({
          analysisRunId: input.analysisRunId,
          userId: input.userId ?? null,
          anonTokenHash: input.anonTokenHash,
          model: input.model,
          promptVersion: input.promptVersion,
          turnCount: 0,
          tokensUsed: 0,
        })
        .returning();
      return row as ChatSessionRecord;
    },

    async verifyAndLoadChatSession(sessionId, sessionToken) {
      const [row] = await db
        .select()
        .from(chatSessions)
        .where(eq(chatSessions.id, sessionId))
        .limit(1);
      if (!row) return null;
      if (!verifySessionTokenHash(row.anonTokenHash, sessionToken)) {
        return null;
      }
      return row as ChatSessionRecord;
    },

    async getRecentMessages(sessionId, limit = 6) {
      const rows = await db
        .select()
        .from(chatMessages)
        .where(eq(chatMessages.sessionId, sessionId))
        .orderBy(desc(chatMessages.createdAt))
        .limit(Math.max(1, limit));
      return (rows.reverse() as ChatMessageRecord[]);
    },

    async appendChatTurn(input) {
      const userTs = new Date();
      const assistantTs = new Date(userTs.getTime() + 1);
      await db.insert(chatMessages).values([
        {
          sessionId: input.sessionId,
          role: "user",
          content: input.userContent,
          citationsJson: [],
          createdAt: userTs,
        },
        {
          sessionId: input.sessionId,
          role: "assistant",
          content: input.assistantContent,
          citationsJson: input.citationsJson,
          createdAt: assistantTs,
        },
      ]);

      const [updated] = await db
        .update(chatSessions)
        .set({
          turnCount: sql`${chatSessions.turnCount} + 1`,
          tokensUsed: sql`${chatSessions.tokensUsed} + ${Math.max(0, Math.trunc(input.tokensDelta))}`,
          model: input.model,
          promptVersion: input.promptVersion,
          updatedAt: new Date(),
        })
        .where(eq(chatSessions.id, input.sessionId))
        .returning({
          turnCount: chatSessions.turnCount,
          tokensUsed: chatSessions.tokensUsed,
        });

      return updated || { turnCount: 0, tokensUsed: 0 };
    },

    async upsertLlmUsage(input) {
      await db
        .insert(llmUsage)
        .values({
          invocationId: input.invocationId,
          analysisRunId: input.analysisRunId ?? null,
          chatSessionId: input.chatSessionId ?? null,
          userId: input.userId ?? null,
          feature: input.feature,
          model: input.model,
          promptVersion: input.promptVersion,
          inputTokens: Math.max(0, Math.trunc(input.inputTokens)),
          outputTokens: Math.max(0, Math.trunc(input.outputTokens)),
          costMicrodollars: Math.max(0, Math.trunc(input.costMicrodollars)),
          latencyMs: Math.max(0, Math.trunc(input.latencyMs)),
        })
        .onConflictDoUpdate({
          target: llmUsage.invocationId,
          targetWhere: sql`${llmUsage.invocationId} IS NOT NULL`,
          set: {
            inputTokens: sql`GREATEST(${llmUsage.inputTokens}, ${Math.max(0, Math.trunc(input.inputTokens))})`,
            outputTokens: sql`GREATEST(${llmUsage.outputTokens}, ${Math.max(0, Math.trunc(input.outputTokens))})`,
            costMicrodollars: sql`GREATEST(${llmUsage.costMicrodollars}, ${Math.max(0, Math.trunc(input.costMicrodollars))})`,
            latencyMs: sql`GREATEST(${llmUsage.latencyMs}, ${Math.max(0, Math.trunc(input.latencyMs))})`,
          },
        });
    },

    async upsertUser(input) {
      const [row] = await db
        .insert(users)
        .values({
          githubUserId: input.githubUserId,
          login: input.login,
        })
        .onConflictDoUpdate({
          target: users.githubUserId,
          set: {
            login: input.login,
            updatedAt: new Date(),
          },
        })
        .returning();
      return row as UserRecord;
    },

    async getUserById(userId) {
      const [row] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      return (row as UserRecord) || null;
    },

    async updateUserPrivacyPreferences(userId, prefs) {
      const updates: Partial<typeof users.$inferInsert> = { updatedAt: new Date() };
      if (typeof prefs.aiCodeConsent === "boolean") updates.aiCodeConsent = prefs.aiCodeConsent;
      if (typeof prefs.osvLookupConsent === "boolean") updates.osvLookupConsent = prefs.osvLookupConsent;
      if (typeof prefs.deterministicOnly === "boolean") updates.deterministicOnly = prefs.deterministicOnly;

      const [updated] = await db
        .update(users)
        .set(updates)
        .where(eq(users.id, userId))
        .returning();
      return (updated as UserRecord) || null;
    },

    async createUserSession(input) {
      const [row] = await db
        .insert(userSessions)
        .values({
          ...(input.id ? { id: input.id } : {}),
          userId: input.userId,
          tokenHash: input.tokenHash,
          encryptedOauthToken: input.encryptedOauthToken ?? null,
          oauthTokenUpdatedAt: input.oauthTokenUpdatedAt ?? null,
          expiresAt: input.expiresAt,
        })
        .returning();
      return row as UserSessionRecord;
    },

    async getActiveUserSession(sessionId, tokenHash, nowMs = Date.now()) {
      const [row] = await db
        .select()
        .from(userSessions)
        .where(
          and(
            eq(userSessions.id, sessionId),
            eq(userSessions.tokenHash, tokenHash),
            isNull(userSessions.revokedAt)
          )
        )
        .limit(1);
      if (!row || row.expiresAt.getTime() <= nowMs) return null;
      const [user] = await db.select().from(users).where(eq(users.id, row.userId)).limit(1);
      if (!user) return null;
      return {
        session: row as UserSessionRecord,
        user: user as UserRecord,
      };
    },

    async revokeUserSession(sessionId) {
      await db
        .update(userSessions)
        .set({
          revokedAt: new Date(),
          encryptedOauthToken: null,
          oauthTokenUpdatedAt: null,
        })
        .where(eq(userSessions.id, sessionId));
    },

    async revokeAllUserSessions(userId) {
      await db
        .update(userSessions)
        .set({
          revokedAt: new Date(),
          encryptedOauthToken: null,
          oauthTokenUpdatedAt: null,
        })
        .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
    },

    async syncUserInstallations(userId, list, options) {
      const results: Array<{ installation: GitHubInstallationRecord; repositories: RepositoryRecord[] }> = [];
      const syncedDbIds: string[] = [];

      for (const item of list) {
        const [priorInst] = await db
          .select()
          .from(githubInstallations)
          .where(eq(githubInstallations.installationId, item.installationId))
          .limit(1);
        const wasInactive = Boolean(priorInst?.revokedAt || priorInst?.suspendedAt);

        const [inst] = await db
          .insert(githubInstallations)
          .values({
            installationId: item.installationId,
            accountId: item.accountId,
            accountType: item.accountType,
            accountLogin: item.accountLogin,
            permissionsJson: item.permissions,
            suspendedAt: item.suspendedAt,
            revokedAt: null,
          })
          .onConflictDoUpdate({
            target: githubInstallations.installationId,
            set: {
              accountId: item.accountId,
              accountType: item.accountType,
              accountLogin: item.accountLogin,
              permissionsJson: item.permissions,
              suspendedAt: item.suspendedAt,
              revokedAt: null,
            },
          })
          .returning();

        const [existingLink] = await db
          .select({ id: userInstallations.id })
          .from(userInstallations)
          .where(
            and(
              eq(userInstallations.userId, userId),
              eq(userInstallations.installationId, inst.id)
            )
          )
          .limit(1);
        const restoredAccess = (!existingLink || wasInactive) && !item.suspendedAt;

        syncedDbIds.push(inst.id);
        await db
          .insert(userInstallations)
          .values({
            userId,
            installationId: inst.id,
          })
          .onConflictDoNothing();

        // Replace installation repo links cleanly for this installation
        await db
          .delete(installationRepositories)
          .where(eq(installationRepositories.installationId, inst.id));

        const linkedRepos: RepositoryRecord[] = [];
        for (const repoInput of item.repositories) {
          const [repoRow] = await db
            .insert(repositories)
            .values({
              githubRepoId: repoInput.githubRepoId,
              owner: repoInput.owner.toLowerCase(),
              name: repoInput.name.toLowerCase(),
              isPrivate: Boolean(repoInput.isPrivate),
              defaultBranch: repoInput.defaultBranch,
            })
            .onConflictDoUpdate({
              target: repositories.githubRepoId,
              set: {
                owner: repoInput.owner.toLowerCase(),
                name: repoInput.name.toLowerCase(),
                isPrivate: Boolean(repoInput.isPrivate),
                defaultBranch: repoInput.defaultBranch,
                updatedAt: new Date(),
              },
            })
            .returning();

          await db
            .insert(installationRepositories)
            .values({
              installationId: inst.id,
              repositoryId: repoRow.id,
            })
            .onConflictDoNothing();

          linkedRepos.push(repoRow as RepositoryRecord);
        }

        if (linkedRepos.length > 0) {
          await db
            .update(repoSubscriptions)
            .set({
              installationId: inst.id,
              ...(restoredAccess ? { lastScannedAt: null } : {}),
            })
            .where(
              and(
                eq(repoSubscriptions.userId, userId),
                inArray(
                  repoSubscriptions.repositoryId,
                  linkedRepos.map((r) => r.id)
                )
              )
            );
        }

        results.push({
          installation: inst as GitHubInstallationRecord,
          repositories: linkedRepos,
        });
      }

      // Only detach removed user-installation links when GitHub confirmed a complete list
      if (options?.complete === true) {
        if (syncedDbIds.length === 0) {
          await db
            .delete(userInstallations)
            .where(eq(userInstallations.userId, userId));
        } else {
          await db
            .delete(userInstallations)
            .where(
              and(
                eq(userInstallations.userId, userId),
                notInArray(userInstallations.installationId, syncedDbIds)
              )
            );
        }
      }

      return results;
    },

    async listUserInstallations(userId) {
      const joined = await db
        .select({ installation: githubInstallations })
        .from(userInstallations)
        .innerJoin(
          githubInstallations,
          eq(userInstallations.installationId, githubInstallations.id)
        )
        .where(eq(userInstallations.userId, userId));

      const out: Array<{ installation: GitHubInstallationRecord; repositories: RepositoryRecord[] }> = [];
      for (const row of joined) {
        const inst = row.installation;
        const links = await db
          .select({ repo: repositories })
          .from(installationRepositories)
          .innerJoin(repositories, eq(installationRepositories.repositoryId, repositories.id))
          .where(eq(installationRepositories.installationId, inst.id));
        out.push({
          installation: inst as GitHubInstallationRecord,
          repositories: links.map((l) => l.repo as RepositoryRecord),
        });
      }
      return out;
    },

    async getAuthorizedInstallationForRepo(userId, owner, name) {
      const rows = await db
        .select({
          installation: githubInstallations,
          repository: repositories,
        })
        .from(userInstallations)
        .innerJoin(
          githubInstallations,
          eq(userInstallations.installationId, githubInstallations.id)
        )
        .innerJoin(
          installationRepositories,
          eq(installationRepositories.installationId, githubInstallations.id)
        )
        .innerJoin(repositories, eq(installationRepositories.repositoryId, repositories.id))
        .where(
          and(
            eq(userInstallations.userId, userId),
            eq(repositories.owner, owner.toLowerCase()),
            eq(repositories.name, name.toLowerCase()),
            isNull(githubInstallations.suspendedAt),
            isNull(githubInstallations.revokedAt)
          )
        )
        .limit(1);
      if (!rows[0]) return null;
      return {
        installation: rows[0].installation as GitHubInstallationRecord,
        repository: rows[0].repository as RepositoryRecord,
      };
    },

    async markInstallationStatus(installationId, status) {
      const updates: Partial<typeof githubInstallations.$inferInsert> = {};
      if ("suspendedAt" in status) updates.suspendedAt = status.suspendedAt ?? null;
      if ("revokedAt" in status) updates.revokedAt = status.revokedAt ?? null;
      await db
        .update(githubInstallations)
        .set(updates)
        .where(eq(githubInstallations.installationId, installationId));
    },

    async upsertRepoSubscription(input) {
      const [row] = await db
        .insert(repoSubscriptions)
        .values({
          userId: input.userId,
          repositoryId: input.repositoryId,
          installationId: input.installationId ?? null,
          deterministicOnly: input.deterministicOnly,
          allowOsvLookup: input.allowOsvLookup,
          cadence: input.cadence,
        })
        .onConflictDoUpdate({
          target: [repoSubscriptions.userId, repoSubscriptions.repositoryId],
          set: {
            installationId: input.installationId ?? null,
            deterministicOnly: input.deterministicOnly,
            allowOsvLookup: input.allowOsvLookup,
            cadence: input.cadence,
          },
        })
        .returning();
      return row as RepoSubscriptionRecord;
    },

    async listDueScheduledSubscriptions(limit, cutoffMs) {
      const cutoffDate = new Date(cutoffMs);
      const rows = await db
        .select({
          subscription: repoSubscriptions,
          user: users,
          repository: repositories,
          installation: githubInstallations,
        })
        .from(repoSubscriptions)
        .innerJoin(users, eq(repoSubscriptions.userId, users.id))
        .innerJoin(repositories, eq(repoSubscriptions.repositoryId, repositories.id))
        .leftJoin(
          githubInstallations,
          eq(repoSubscriptions.installationId, githubInstallations.id)
        )
        .where(
          and(
            eq(repoSubscriptions.cadence, "daily"),
            sql`(${repoSubscriptions.lastScannedAt} IS NULL OR ${repoSubscriptions.lastScannedAt} <= ${cutoffDate})`
          )
        )
        .orderBy(sql`${repoSubscriptions.lastScannedAt} ASC NULLS FIRST`)
        .limit(Math.max(1, limit));

      return rows.map((r) => ({
        subscription: r.subscription as RepoSubscriptionRecord,
        user: r.user as UserRecord,
        repository: r.repository as RepositoryRecord,
        installation: (r.installation as GitHubInstallationRecord) || null,
      }));
    },

    async markSubscriptionScanned(subscriptionId, nowMs) {
      await db
        .update(repoSubscriptions)
        .set({ lastScannedAt: new Date(nowMs) })
        .where(eq(repoSubscriptions.id, subscriptionId));
    },

    async getRepoHistorySnapshots(input) {
      const [repo] = await db
        .select()
        .from(repositories)
        .where(
          and(
            eq(repositories.owner, input.owner.toLowerCase()),
            eq(repositories.name, input.name.toLowerCase())
          )
        )
        .limit(1);
      if (!repo) return [];

      const limit = Math.max(1, Math.min(RETENTION_POLICY.maxSnapshotsPerRepo, input.limit ?? 20));
      const runRows = await db
        .select()
        .from(analysisRuns)
        .where(
          and(
            eq(analysisRuns.repositoryId, repo.id),
            inArray(analysisRuns.status, ["completed", "partial"]),
            input.userId
              ? sql`(${analysisRuns.isPrivate} = false OR ${analysisRuns.triggeredByUserId} = ${input.userId})`
              : eq(analysisRuns.isPrivate, false)
          )
        )
        .orderBy(desc(analysisRuns.createdAt))
        .limit(limit);

      const out: Array<{ run: AnalysisRunRecord; findings: FindingRecord[] }> = [];
      for (const r of runRows) {
        const fRows = await db
          .select()
          .from(findings)
          .where(eq(findings.analysisRunId, r.id))
          .limit(200);
        out.push({
          run: r as AnalysisRunRecord,
          findings: fRows as FindingRecord[],
        });
      }
      return out;
    },

    async deleteRepositoryHistoryForUser(userId, owner, name) {
      const [repo] = await db
        .select()
        .from(repositories)
        .where(
          and(
            eq(repositories.owner, owner.toLowerCase()),
            eq(repositories.name, name.toLowerCase())
          )
        )
        .limit(1);
      if (!repo) return { deletedRunsCount: 0 };

      // Tenant-scoped: delete only runs triggered by this user on this repository,
      // plus remove this user's subscription for the repository.
      const deletedRuns = await db
        .delete(analysisRuns)
        .where(
          and(
            eq(analysisRuns.repositoryId, repo.id),
            eq(analysisRuns.triggeredByUserId, userId)
          )
        )
        .returning({ id: analysisRuns.id });

      await db
        .delete(repoSubscriptions)
        .where(
          and(
            eq(repoSubscriptions.repositoryId, repo.id),
            eq(repoSubscriptions.userId, userId)
          )
        );

      return { deletedRunsCount: deletedRuns.length };
    },

    async deleteAllUserAccountData(userId) {
      await db
        .update(userSessions)
        .set({ encryptedOauthToken: null, oauthTokenUpdatedAt: null })
        .where(eq(userSessions.userId, userId));
      await db.delete(userSessions).where(eq(userSessions.userId, userId));
      await db.delete(fixSuggestions).where(eq(fixSuggestions.userId, userId));
      await db.delete(repoSubscriptions).where(eq(repoSubscriptions.userId, userId));
      await db.delete(chatSessions).where(eq(chatSessions.userId, userId));
      const deletedRuns = await db
        .delete(analysisRuns)
        .where(eq(analysisRuns.triggeredByUserId, userId))
        .returning({ id: analysisRuns.id });
      await db
        .delete(userInstallations)
        .where(eq(userInstallations.userId, userId));
      await db.delete(users).where(eq(users.id, userId));
      return { deletedRunsCount: deletedRuns.length };
    },

    async pruneExpiredRetentionData(
      nowMs = Date.now(),
      batchLimit = RETENTION_POLICY.defaultBatchLimit
    ) {
      const cap = normalizeRetentionBatchLimit(batchLimit);
      const chatCutoff = new Date(nowMs - RETENTION_POLICY.chatRetentionDays * 86_400_000);
      const runCutoff = new Date(nowMs - RETENTION_POLICY.historyRetentionDays * 86_400_000);
      const jobCutoff = new Date(nowMs - RETENTION_POLICY.analysisJobRetentionDays * 86_400_000);
      const webhookCutoff = new Date(
        nowMs - RETENTION_POLICY.webhookDeliveryRetentionDays * 86_400_000
      );
      const usageCutoff = new Date(nowMs - RETENTION_POLICY.llmUsageRetentionDays * 86_400_000);

      const expiredChats = await db
        .select({ id: chatSessions.id })
        .from(chatSessions)
        .where(lt(chatSessions.updatedAt, chatCutoff))
        .limit(cap);

      let deletedChatSessionsCount = 0;
      if (expiredChats.length > 0) {
        const res = await db
          .delete(chatSessions)
          .where(inArray(chatSessions.id, expiredChats.map((c) => c.id)))
          .returning({ id: chatSessions.id });
        deletedChatSessionsCount = res.length;
      }

      const expiredRuns = await db
        .select({ id: analysisRuns.id })
        .from(analysisRuns)
        .where(lt(analysisRuns.createdAt, runCutoff))
        .limit(cap);

      let deletedRunsCount = 0;
      if (expiredRuns.length > 0) {
        const res = await db
          .delete(analysisRuns)
          .where(inArray(analysisRuns.id, expiredRuns.map((r) => r.id)))
          .returning({ id: analysisRuns.id });
        deletedRunsCount = res.length;
      }

      const expiredJobs = await db
        .select({ id: analysisJobs.id })
        .from(analysisJobs)
        .where(
          and(
            inArray(analysisJobs.status, ["completed", "failed", "superseded"]),
            lt(analysisJobs.createdAt, jobCutoff),
            or(isNull(analysisJobs.completedAt), lt(analysisJobs.completedAt, jobCutoff))
          )
        )
        .limit(cap);

      let deletedAnalysisJobsCount = 0;
      if (expiredJobs.length > 0) {
        const res = await db
          .delete(analysisJobs)
          .where(inArray(analysisJobs.id, expiredJobs.map((j) => j.id)))
          .returning({ id: analysisJobs.id });
        deletedAnalysisJobsCount = res.length;
      }

      const expiredDeliveries = await db
        .select({ deliveryId: webhookDeliveries.deliveryId })
        .from(webhookDeliveries)
        .where(
          and(
            inArray(webhookDeliveries.status, ["processed", "ignored", "failed"]),
            lt(webhookDeliveries.receivedAt, webhookCutoff),
            notExists(
              db
                .select({ id: analysisJobs.id })
                .from(analysisJobs)
                .where(
                  and(
                    eq(analysisJobs.deliveryId, webhookDeliveries.deliveryId),
                    inArray(analysisJobs.status, ["queued", "running"])
                  )
                )
            )
          )
        )
        .limit(cap);

      let deletedWebhookDeliveriesCount = 0;
      if (expiredDeliveries.length > 0) {
        const res = await db
          .delete(webhookDeliveries)
          .where(
            inArray(
              webhookDeliveries.deliveryId,
              expiredDeliveries.map((d) => d.deliveryId)
            )
          )
          .returning({ deliveryId: webhookDeliveries.deliveryId });
        deletedWebhookDeliveriesCount = res.length;
      }

      const expiredUsage = await db
        .select({ id: llmUsage.id })
        .from(llmUsage)
        .where(lt(llmUsage.createdAt, usageCutoff))
        .limit(cap);

      let deletedLlmUsageCount = 0;
      if (expiredUsage.length > 0) {
        const res = await db
          .delete(llmUsage)
          .where(inArray(llmUsage.id, expiredUsage.map((u) => u.id)))
          .returning({ id: llmUsage.id });
        deletedLlmUsageCount = res.length;
      }

      return {
        deletedRunsCount,
        deletedChatSessionsCount,
        deletedWebhookDeliveriesCount,
        deletedAnalysisJobsCount,
        deletedLlmUsageCount,
      };
    },

    async recordWebhookDeliveryIfNew(input) {
      const now = new Date(input.nowMs ?? Date.now());
      const [inserted] = await db
        .insert(webhookDeliveries)
        .values({
          deliveryId: input.deliveryId,
          installationId: input.installationId,
          eventType: input.eventType,
          status: input.status,
          receivedAt: now,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted) {
        return { inserted: true, record: inserted as WebhookDeliveryRecord };
      }
      const [existing] = await db
        .select()
        .from(webhookDeliveries)
        .where(eq(webhookDeliveries.deliveryId, input.deliveryId))
        .limit(1);
      return {
        inserted: false,
        record: (existing as WebhookDeliveryRecord) || null,
      };
    },

    async reclaimWebhookDelivery(deliveryId, nowMs = Date.now(), staleAcceptedAgeMs = 15_000) {
      const staleCutoff = new Date(nowMs - Math.max(1_000, staleAcceptedAgeMs));
      const now = new Date(nowMs);
      const [reclaimed] = await db
        .update(webhookDeliveries)
        .set({ status: "accepted", receivedAt: now })
        .where(
          and(
            eq(webhookDeliveries.deliveryId, deliveryId),
            or(
              eq(webhookDeliveries.status, "failed"),
              and(
                eq(webhookDeliveries.status, "accepted"),
                lte(webhookDeliveries.receivedAt, staleCutoff)
              )
            )
          )
        )
        .returning();
      if (reclaimed) {
        return { reclaimed: true, record: reclaimed as WebhookDeliveryRecord };
      }
      const [existing] = await db
        .select()
        .from(webhookDeliveries)
        .where(eq(webhookDeliveries.deliveryId, deliveryId))
        .limit(1);
      return {
        reclaimed: false,
        record: (existing as WebhookDeliveryRecord) || null,
      };
    },

    async updateWebhookDeliveryStatus(deliveryId, status) {
      await db
        .update(webhookDeliveries)
        .set({ status })
        .where(eq(webhookDeliveries.deliveryId, deliveryId));
    },

    async getAnalysisJobByDeliveryId(deliveryId) {
      const [row] = await db
        .select()
        .from(analysisJobs)
        .where(eq(analysisJobs.deliveryId, deliveryId))
        .limit(1);
      return (row as AnalysisJobRecord) || null;
    },

    async getInstallationByGitHubId(installationId) {
      const [row] = await db
        .select()
        .from(githubInstallations)
        .where(eq(githubInstallations.installationId, installationId))
        .limit(1);
      return (row as GitHubInstallationRecord) || null;
    },

    async applyInstallationWebhookEvent(input) {
      const [existing] = await db
        .select()
        .from(githubInstallations)
        .where(eq(githubInstallations.installationId, input.installationId))
        .limit(1);

      let instDbId: string | null = existing?.id || null;

      if (input.action === "deleted") {
        if (instDbId) {
          await db
            .update(githubInstallations)
            .set({ revokedAt: input.revokedAt ?? new Date() })
            .where(eq(githubInstallations.id, instDbId));
        }
        return;
      }

      if (input.action === "suspend") {
        if (instDbId) {
          await db
            .update(githubInstallations)
            .set({ suspendedAt: input.suspendedAt ?? new Date() })
            .where(eq(githubInstallations.id, instDbId));
        }
        return;
      }

      if (input.action === "unsuspend") {
        if (instDbId) {
          await db
            .update(githubInstallations)
            .set({ suspendedAt: null })
            .where(eq(githubInstallations.id, instDbId));
        }
        return;
      }

      if (!instDbId && typeof input.accountId === "number" && input.accountLogin) {
        const [created] = await db
          .insert(githubInstallations)
          .values({
            installationId: input.installationId,
            accountId: input.accountId,
            accountType: input.accountType || "User",
            accountLogin: input.accountLogin,
            permissionsJson: input.permissions || {},
            suspendedAt: input.suspendedAt ?? null,
            revokedAt: null,
          })
          .onConflictDoUpdate({
            target: githubInstallations.installationId,
            set: {
              accountLogin: input.accountLogin,
              permissionsJson: input.permissions || {},
              suspendedAt: input.suspendedAt ?? null,
              revokedAt: null,
            },
          })
          .returning();
        instDbId = created.id;
      } else if (instDbId && input.permissions) {
        await db
          .update(githubInstallations)
          .set({ permissionsJson: input.permissions, revokedAt: null })
          .where(eq(githubInstallations.id, instDbId));
      }

      if (!instDbId) return;

      for (const r of input.repositoriesAdded || []) {
        const [repoRow] = await db
          .insert(repositories)
          .values({
            githubRepoId: r.githubRepoId,
            owner: r.owner.toLowerCase(),
            name: r.name.toLowerCase(),
            isPrivate: Boolean(r.isPrivate),
            defaultBranch: r.defaultBranch,
          })
          .onConflictDoUpdate({
            target: repositories.githubRepoId,
            set: {
              owner: r.owner.toLowerCase(),
              name: r.name.toLowerCase(),
              isPrivate: Boolean(r.isPrivate),
              defaultBranch: r.defaultBranch,
              updatedAt: new Date(),
            },
          })
          .returning();
        await db
          .insert(installationRepositories)
          .values({ installationId: instDbId, repositoryId: repoRow.id })
          .onConflictDoNothing();
      }

      for (const rem of input.repositoriesRemoved || []) {
        const [repoRow] = await db
          .select({ id: repositories.id })
          .from(repositories)
          .where(
            and(
              eq(repositories.owner, rem.owner.toLowerCase()),
              eq(repositories.name, rem.name.toLowerCase())
            )
          )
          .limit(1);
        if (repoRow) {
          await db
            .delete(installationRepositories)
            .where(
              and(
                eq(installationRepositories.installationId, instDbId),
                eq(installationRepositories.repositoryId, repoRow.id)
              )
            );
        }
      }
    },

    async enqueueAnalysisJob(input) {
      const now = new Date(input.nowMs ?? Date.now());

      // Insert replacement job FIRST so an enqueue error never supersedes older active jobs.
      const [inserted] = await db
        .insert(analysisJobs)
        .values({
          deliveryId: input.deliveryId,
          repositoryId: input.repositoryId,
          installationId: input.installationId,
          jobType: input.jobType || "pr_review",
          commitSha: input.commitSha,
          baseSha: input.baseSha ?? null,
          prNumber: input.prNumber ?? null,
          status: "queued",
          attempts: 0,
          maxAttempts: input.maxAttempts ?? 3,
          checkpointJson: {},
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning();

      if (inserted) {
        if (typeof input.prNumber === "number") {
          try {
            // Supersede older queued jobs only after the replacement job is durably inserted.
            await db
              .update(analysisJobs)
              .set({ status: "superseded", completedAt: now })
              .where(
                and(
                  eq(analysisJobs.repositoryId, input.repositoryId),
                  eq(analysisJobs.prNumber, input.prNumber),
                  eq(analysisJobs.status, "queued"),
                  ne(analysisJobs.commitSha, input.commitSha),
                  ne(analysisJobs.id, inserted.id)
                )
              );
          } catch {
            // Safe fallback: `isLatestPrJob` rejects older jobs by createdAt even if supersede fails.
          }
        }
        return { action: "enqueued", job: inserted as AnalysisJobRecord };
      }

      const [existing] = await db
        .select()
        .from(analysisJobs)
        .where(
          and(
            eq(analysisJobs.repositoryId, input.repositoryId),
            eq(analysisJobs.commitSha, input.commitSha),
            input.prNumber != null
              ? eq(analysisJobs.prNumber, input.prNumber)
              : isNull(analysisJobs.prNumber),
            inArray(analysisJobs.status, ["queued", "running"])
          )
        )
        .limit(1);
      return { action: "duplicate", job: existing as AnalysisJobRecord };
    },

    async getAnalysisJobById(jobId) {
      const [row] = await db
        .select()
        .from(analysisJobs)
        .where(eq(analysisJobs.id, jobId))
        .limit(1);
      return (row as AnalysisJobRecord) || null;
    },

    async getRepositoryById(repositoryId) {
      const [row] = await db
        .select()
        .from(repositories)
        .where(eq(repositories.id, repositoryId))
        .limit(1);
      return (row as RepositoryRecord) || null;
    },

    async claimAnalysisJob(input) {
      const nowMs = input.nowMs ?? Date.now();
      const now = new Date(nowMs);
      const leaseMs = input.leaseDurationMs ?? 8_000;
      const leaseExpiresAt = new Date(nowMs + leaseMs);

      let target: AnalysisJobRecord | null = null;
      if (input.jobId) {
        const [found] = await db
          .select()
          .from(analysisJobs)
          .where(eq(analysisJobs.id, input.jobId))
          .limit(1);
        target = (found as AnalysisJobRecord) || null;
        if (!target) return { claimed: false, reason: "not_found" };
      } else {
        const [found] = await db
          .select()
          .from(analysisJobs)
          .where(
            or(
              and(
                eq(analysisJobs.status, "queued"),
                or(isNull(analysisJobs.nextRetryAt), lte(analysisJobs.nextRetryAt, now))
              ),
              and(
                eq(analysisJobs.status, "running"),
                lte(analysisJobs.leaseExpiresAt, now)
              )
            )
          )
          .orderBy(asc(analysisJobs.createdAt))
          .limit(1);
        target = (found as AnalysisJobRecord) || null;
        if (!target) return { claimed: false, reason: "not_found" };
      }

      if (["completed", "failed", "superseded"].includes(target.status)) {
        return { claimed: false, reason: "terminal" };
      }
      if (
        target.status === "running" &&
        target.leaseExpiresAt &&
        target.leaseExpiresAt.getTime() > nowMs
      ) {
        return { claimed: false, reason: "not_due_or_busy" };
      }
      if (
        target.status === "queued" &&
        target.nextRetryAt &&
        target.nextRetryAt.getTime() > nowMs
      ) {
        return { claimed: false, reason: "not_due_or_busy" };
      }
      if (target.attempts >= target.maxAttempts) {
        await db
          .update(analysisJobs)
          .set({
            status: "failed",
            errorCode: "MAX_ATTEMPTS_EXCEEDED",
            errorMessage: "Job exceeded maximum allowed retry attempts.",
            completedAt: now,
          })
          .where(eq(analysisJobs.id, target.id));
        return { claimed: false, reason: "exhausted" };
      }

      const [claimed] = await db
        .update(analysisJobs)
        .set({
          status: "running",
          attempts: target.attempts + 1,
          heartbeatAt: now,
          leaseExpiresAt,
          nextRetryAt: null,
        })
        .where(
          and(
            eq(analysisJobs.id, target.id),
            eq(analysisJobs.status, target.status),
            eq(analysisJobs.attempts, target.attempts)
          )
        )
        .returning();

      if (!claimed) {
        return { claimed: false, reason: "not_due_or_busy" };
      }
      return { claimed: true, job: claimed as AnalysisJobRecord };
    },

    async heartbeatAnalysisJob(input) {
      const nowMs = input.nowMs ?? Date.now();
      const now = new Date(nowMs);
      const leaseMs = input.leaseDurationMs ?? 8_000;
      await db
        .update(analysisJobs)
        .set({
          heartbeatAt: now,
          leaseExpiresAt: new Date(nowMs + leaseMs),
          ...(input.checkpointJson ? { checkpointJson: input.checkpointJson } : {}),
        })
        .where(and(eq(analysisJobs.id, input.jobId), eq(analysisJobs.status, "running")));
    },

    async rescheduleAnalysisJob(input) {
      const nowMs = input.nowMs ?? Date.now();
      const now = new Date(nowMs);
      const [current] = await db
        .select()
        .from(analysisJobs)
        .where(eq(analysisJobs.id, input.jobId))
        .limit(1);
      if (!current) return null;

      if (current.attempts >= current.maxAttempts) {
        const [failed] = await db
          .update(analysisJobs)
          .set({
            status: "failed",
            errorCode: input.errorCode || "RETRY_EXHAUSTED",
            errorMessage: (input.errorMessage || "Job exhausted retry budget.").slice(0, 400),
            ...(input.checkpointJson ? { checkpointJson: input.checkpointJson } : {}),
            leaseExpiresAt: null,
            completedAt: now,
          })
          .where(eq(analysisJobs.id, input.jobId))
          .returning();
        return (failed as AnalysisJobRecord) || null;
      }

      const [requeued] = await db
        .update(analysisJobs)
        .set({
          status: "queued",
          errorCode: input.errorCode ?? null,
          errorMessage: input.errorMessage ? input.errorMessage.slice(0, 400) : null,
          ...(input.checkpointJson ? { checkpointJson: input.checkpointJson } : {}),
          leaseExpiresAt: null,
          nextRetryAt: new Date(nowMs + Math.max(0, input.delayMs ?? 15_000)),
        })
        .where(eq(analysisJobs.id, input.jobId))
        .returning();
      return (requeued as AnalysisJobRecord) || null;
    },

    async completeAnalysisJob(input) {
      const now = new Date(input.nowMs ?? Date.now());
      await db
        .update(analysisJobs)
        .set({
          status: "completed",
          ...(input.checkpointJson ? { checkpointJson: input.checkpointJson } : {}),
          leaseExpiresAt: null,
          completedAt: now,
        })
        .where(eq(analysisJobs.id, input.jobId));
    },

    async failAnalysisJob(input) {
      const now = new Date(input.nowMs ?? Date.now());
      await db
        .update(analysisJobs)
        .set({
          status: "failed",
          errorCode: input.errorCode,
          errorMessage: input.errorMessage.slice(0, 400),
          ...(input.checkpointJson ? { checkpointJson: input.checkpointJson } : {}),
          leaseExpiresAt: null,
          completedAt: now,
        })
        .where(eq(analysisJobs.id, input.jobId));
    },

    async listRecoverableAnalysisJobs(limit, nowMs = Date.now()) {
      const now = new Date(nowMs);
      const rows = await db
        .select()
        .from(analysisJobs)
        .where(
          or(
            and(
              eq(analysisJobs.status, "queued"),
              or(isNull(analysisJobs.nextRetryAt), lte(analysisJobs.nextRetryAt, now))
            ),
            and(
              eq(analysisJobs.status, "running"),
              lte(analysisJobs.leaseExpiresAt, now)
            )
          )
        )
        .orderBy(asc(analysisJobs.createdAt))
        .limit(Math.max(1, limit));
      return rows as AnalysisJobRecord[];
    },

    async isLatestPrJob(jobId) {
      const [job] = await db
        .select()
        .from(analysisJobs)
        .where(eq(analysisJobs.id, jobId))
        .limit(1);
      if (!job || job.status === "superseded") return false;
      if (job.prNumber == null) return true;
      const [newer] = await db
        .select({ id: analysisJobs.id })
        .from(analysisJobs)
        .where(
          and(
            eq(analysisJobs.repositoryId, job.repositoryId),
            eq(analysisJobs.prNumber, job.prNumber),
            ne(analysisJobs.id, job.id),
            inArray(analysisJobs.status, ["queued", "running"]),
            sql`${analysisJobs.createdAt} > ${job.createdAt}`
          )
        )
        .limit(1);
      return !newer;
    },

    async getRepoAutomationPolicy(repositoryId, installationId) {
      const [repo] = await db
        .select()
        .from(repositories)
        .where(eq(repositories.id, repositoryId))
        .limit(1);
      const isPrivate = Boolean(repo?.isPrivate);

      const linkedUsers: UserRecord[] = [];
      if (installationId != null) {
        const [inst] = await db
          .select()
          .from(githubInstallations)
          .where(eq(githubInstallations.installationId, installationId))
          .limit(1);
        if (inst) {
          const links = await db
            .select({ user: users })
            .from(userInstallations)
            .innerJoin(users, eq(userInstallations.userId, users.id))
            .where(eq(userInstallations.installationId, inst.id));
          for (const row of links) {
            linkedUsers.push(row.user as UserRecord);
          }
        }
      }

      const subs = await db
        .select({ sub: repoSubscriptions, user: users })
        .from(repoSubscriptions)
        .innerJoin(users, eq(repoSubscriptions.userId, users.id))
        .where(eq(repoSubscriptions.repositoryId, repositoryId));

      for (const s of subs) {
        if (!linkedUsers.some((u) => u.id === s.user.id)) {
          linkedUsers.push(s.user as UserRecord);
        }
      }

      const deterministicOnly =
        linkedUsers.some((u) => Boolean(u.deterministicOnly)) ||
        subs.some((s) => Boolean(s.sub.deterministicOnly));
      const anyOsvOptOut =
        linkedUsers.some((u) => u.osvLookupConsent === false) ||
        subs.some((s) => s.sub.allowOsvLookup === false);
      const hasExplicitAiConsent = linkedUsers.some(
        (u) => Boolean(u.aiCodeConsent) && !u.deterministicOnly
      );

      // Private repos require explicit consent; public repos allow AI only when not deterministicOnly
      const aiAllowed = isPrivate
        ? hasExplicitAiConsent && !deterministicOnly
        : !deterministicOnly && linkedUsers.length > 0 && hasExplicitAiConsent;

      return {
        isPrivate,
        aiAllowed,
        allowOsvLookup: !anyOsvOptOut,
        deterministicOnly,
      };
    },

    async getPublicBadgeSummary(owner, name) {
      const [repo] = await db
        .select()
        .from(repositories)
        .where(
          and(
            eq(repositories.owner, owner.toLowerCase()),
            eq(repositories.name, name.toLowerCase())
          )
        )
        .limit(1);

      // Strict non-disclosure for unknown OR private repositories
      if (!repo || repo.isPrivate) {
        return { status: "unavailable_or_private" };
      }

      const [latestRun] = await db
        .select()
        .from(analysisRuns)
        .where(
          and(
            eq(analysisRuns.repositoryId, repo.id),
            eq(analysisRuns.isPrivate, false),
            inArray(analysisRuns.status, ["completed", "partial"])
          )
        )
        .orderBy(desc(analysisRuns.createdAt))
        .limit(1);

      if (!latestRun) {
        return { status: "unavailable_or_private" };
      }

      const metrics = (latestRun.metricsJson || {}) as Record<string, any>;
      const coveragePct =
        typeof metrics.coveragePct === "number" && Number.isFinite(metrics.coveragePct)
          ? metrics.coveragePct
          : null;

      return {
        status: "available",
        repoName: `${repo.owner}/${repo.name}`,
        healthScore: latestRun.healthScore,
        riskScore: latestRun.riskScore,
        securityScore: latestRun.securityScore,
        scoringVersion: latestRun.scoringVersion,
        runStatus: latestRun.status,
        coveragePct,
        analyzedAt: (latestRun.completedAt || latestRun.createdAt).toISOString(),
      };
    },

    async upsertFixSuggestion(input) {
      const now = new Date(input.nowMs ?? Date.now());
      const activeStatuses: FixSuggestionStatus[] = [
        "suggested",
        "pr_opening",
        "pr_opened",
        "ci_pending",
        "ci_passed",
        "ci_failed",
      ];

      const [existingSameUser] = await db
        .select()
        .from(fixSuggestions)
        .where(
          and(
            eq(fixSuggestions.repositoryId, input.repositoryId),
            eq(fixSuggestions.userId, input.userId),
            eq(fixSuggestions.baseCommitSha, input.baseCommitSha),
            eq(fixSuggestions.evidenceId, input.evidenceId),
            inArray(fixSuggestions.status, activeStatuses)
          )
        )
        .limit(1);

      if (existingSameUser) {
        return {
          action: "existing",
          suggestion: existingSameUser as FixSuggestionRecord,
        };
      }

      const [inserted] = await db
        .insert(fixSuggestions)
        .values({
          repositoryId: input.repositoryId,
          userId: input.userId,
          installationId: input.installationId ?? null,
          analysisRunId: input.analysisRunId ?? null,
          findingKind: input.findingKind,
          evidenceId: input.evidenceId,
          evidenceLevel: input.evidenceLevel,
          targetBranch: input.targetBranch,
          baseCommitSha: input.baseCommitSha,
          filePath: input.filePath,
          title: input.title,
          rationale: input.rationale,
          diffPatch: input.diffPatch,
          metadataJson: input.metadataJson,
          status: "suggested",
          prLeaseExpiresAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning();

      if (inserted) {
        try {
          await db
            .update(fixSuggestions)
            .set({ status: "superseded", updatedAt: now })
            .where(
              and(
                eq(fixSuggestions.repositoryId, input.repositoryId),
                eq(fixSuggestions.userId, input.userId),
                eq(fixSuggestions.evidenceId, input.evidenceId),
                eq(fixSuggestions.status, "suggested"),
                ne(fixSuggestions.baseCommitSha, input.baseCommitSha),
                ne(fixSuggestions.id, inserted.id)
              )
            );
        } catch {
          // Best-effort stale cleanup; unique index protects per user & target
        }
        return { action: "created", suggestion: inserted as FixSuggestionRecord };
      }

      const [concurrentRow] = await db
        .select()
        .from(fixSuggestions)
        .where(
          and(
            eq(fixSuggestions.repositoryId, input.repositoryId),
            eq(fixSuggestions.userId, input.userId),
            eq(fixSuggestions.baseCommitSha, input.baseCommitSha),
            eq(fixSuggestions.evidenceId, input.evidenceId),
            inArray(fixSuggestions.status, activeStatuses)
          )
        )
        .limit(1);
      return { action: "existing", suggestion: concurrentRow as FixSuggestionRecord };
    },

    async getFixSuggestionById(id) {
      const [row] = await db
        .select()
        .from(fixSuggestions)
        .where(eq(fixSuggestions.id, id))
        .limit(1);
      return (row as FixSuggestionRecord) || null;
    },

    async listFixSuggestionsByRepo(repositoryId, userId, limit = 25) {
      const cap = Math.max(1, Math.min(50, limit));
      const rows = await db
        .select()
        .from(fixSuggestions)
        .where(
          and(
            eq(fixSuggestions.repositoryId, repositoryId),
            eq(fixSuggestions.userId, userId)
          )
        )
        .orderBy(desc(fixSuggestions.createdAt))
        .limit(cap);
      return rows as FixSuggestionRecord[];
    },

    async claimFixSuggestionForPr(input) {
      const nowMs = input.nowMs ?? Date.now();
      const now = new Date(nowMs);
      const leaseMs = normalizePrClaimLeaseMs(input.leaseDurationMs);
      const leaseExpiresAt = new Date(nowMs + leaseMs);
      const expiryCutoff = new Date(nowMs - leaseMs);

      const [existing] = await db
        .select()
        .from(fixSuggestions)
        .where(eq(fixSuggestions.id, input.id))
        .limit(1);
      if (!existing) {
        return { claimed: false, suggestion: null, reason: "not_found" };
      }
      if (existing.userId !== input.userId) {
        return { claimed: false, suggestion: null, reason: "forbidden" };
      }
      if (existing.prNumber != null) {
        return {
          claimed: false,
          suggestion: existing as FixSuggestionRecord,
          reason: "pr_already_exists",
        };
      }

      const isExpiredOpening =
        existing.status === "pr_opening" &&
        existing.prNumber == null &&
        (existing.prLeaseExpiresAt
          ? existing.prLeaseExpiresAt.getTime() <= nowMs
          : existing.updatedAt.getTime() <= expiryCutoff.getTime());

      if (existing.status !== "suggested" && existing.status !== "failed" && !isExpiredOpening) {
        return {
          claimed: false,
          suggestion: existing as FixSuggestionRecord,
          reason: existing.prNumber != null ? "pr_already_exists" : "already_in_progress",
        };
      }

      const prActiveStatuses: FixSuggestionStatus[] = [
        "pr_opening",
        "pr_opened",
        "ci_pending",
        "ci_passed",
        "ci_failed",
      ];
      const [otherActivePr] = await db
        .select()
        .from(fixSuggestions)
        .where(
          and(
            eq(fixSuggestions.repositoryId, existing.repositoryId),
            eq(fixSuggestions.baseCommitSha, existing.baseCommitSha),
            eq(fixSuggestions.evidenceId, existing.evidenceId),
            ne(fixSuggestions.id, existing.id),
            inArray(fixSuggestions.status, prActiveStatuses)
          )
        )
        .limit(1);
      if (otherActivePr) {
        return {
          claimed: false,
          suggestion: null,
          reason:
            otherActivePr.prNumber != null ? "pr_already_exists" : "already_in_progress",
        };
      }

      const claimWhere =
        existing.status === "pr_opening"
          ? and(
              eq(fixSuggestions.id, input.id),
              eq(fixSuggestions.userId, input.userId),
              eq(fixSuggestions.status, "pr_opening"),
              isNull(fixSuggestions.prNumber),
              or(
                and(
                  isNotNull(fixSuggestions.prLeaseExpiresAt),
                  lte(fixSuggestions.prLeaseExpiresAt, now)
                ),
                and(
                  isNull(fixSuggestions.prLeaseExpiresAt),
                  lte(fixSuggestions.updatedAt, expiryCutoff)
                )
              )
            )
          : and(
              eq(fixSuggestions.id, input.id),
              eq(fixSuggestions.userId, input.userId),
              eq(fixSuggestions.status, existing.status),
              isNull(fixSuggestions.prNumber)
            );

      const [claimed] = await db
        .update(fixSuggestions)
        .set({
          status: "pr_opening",
          headBranch: existing.headBranch || input.headBranch,
          prLeaseExpiresAt: leaseExpiresAt,
          errorCode: null,
          errorMessage: null,
          updatedAt: now,
        })
        .where(claimWhere)
        .returning();
      if (!claimed) {
        const [latest] = await db
          .select()
          .from(fixSuggestions)
          .where(eq(fixSuggestions.id, input.id))
          .limit(1);
        return {
          claimed: false,
          suggestion: (latest as FixSuggestionRecord) || null,
          reason: latest?.prNumber != null ? "pr_already_exists" : "concurrent_claim",
        };
      }
      return { claimed: true, suggestion: claimed as FixSuggestionRecord };
    },

    async updateFixSuggestionPrResult(input) {
      const now = new Date(input.nowMs ?? Date.now());
      const updates: Partial<typeof fixSuggestions.$inferInsert> = {
        status: input.status,
        updatedAt: now,
      };
      if (input.status !== "pr_opening") {
        updates.prLeaseExpiresAt = null;
      }
      if ("headBranch" in input) updates.headBranch = input.headBranch ?? null;
      if ("prNumber" in input) updates.prNumber = input.prNumber ?? null;
      if ("prUrl" in input) updates.prUrl = input.prUrl ?? null;
      if ("headSha" in input) updates.headSha = input.headSha ?? null;
      if ("ciConclusion" in input) updates.ciConclusion = input.ciConclusion ?? null;
      if ("errorCode" in input) updates.errorCode = input.errorCode ?? null;
      if ("errorMessage" in input) {
        updates.errorMessage = input.errorMessage ? input.errorMessage.slice(0, 400) : null;
      }
      if ("mergedAt" in input) updates.mergedAt = input.mergedAt ?? null;
      if ("closedAt" in input) updates.closedAt = input.closedAt ?? null;
      if ("lastEventAt" in input) updates.lastEventAt = input.lastEventAt ?? null;

      const [row] = await db
        .update(fixSuggestions)
        .set(updates)
        .where(eq(fixSuggestions.id, input.id))
        .returning();
      return (row as FixSuggestionRecord) || null;
    },

    async markFixSuggestionSuperseded(id, errorCode, errorMessage, nowMs = Date.now()) {
      await db
        .update(fixSuggestions)
        .set({
          status: "superseded",
          prLeaseExpiresAt: null,
          errorCode,
          errorMessage: errorMessage.slice(0, 400),
          updatedAt: new Date(nowMs),
        })
        .where(eq(fixSuggestions.id, id));
    },

    async updateFixOutcomeFromWebhook(input) {
      const eventDate = new Date(input.eventAtMs);
      const conditions = [eq(fixSuggestions.repositoryId, input.repositoryId)];
      if (typeof input.prNumber === "number" && Number.isFinite(input.prNumber)) {
        conditions.push(eq(fixSuggestions.prNumber, input.prNumber));
      } else if (input.headSha) {
        conditions.push(eq(fixSuggestions.headSha, input.headSha));
      } else if (input.headBranch) {
        conditions.push(eq(fixSuggestions.headBranch, input.headBranch));
      } else {
        return 0;
      }

      const candidates = await db
        .select()
        .from(fixSuggestions)
        .where(and(...conditions));

      const incomingSha =
        typeof input.headSha === "string" && input.headSha.trim()
          ? input.headSha.trim().toLowerCase()
          : null;

      let updatedCount = 0;
      for (const row of candidates as FixSuggestionRecord[]) {
        if (row.lastEventAt && eventDate.getTime() < row.lastEventAt.getTime()) {
          continue; // Reject out-of-order stale webhook event
        }
        if (row.status === "merged" && input.outcome !== "merged") {
          continue; // Terminal merged PR is never overwritten by delayed CI/close events
        }
        if (
          row.status === "closed_unmerged" &&
          (input.outcome === "ci_passed" ||
            input.outcome === "ci_failed" ||
            input.outcome === "ci_pending")
        ) {
          continue; // Delayed CI completion must not reopen closed PR state
        }

        const rowSha =
          typeof row.headSha === "string" && row.headSha.trim()
            ? row.headSha.trim().toLowerCase()
            : null;
        const isNewHeadSha = Boolean(incomingSha && rowSha && incomingSha !== rowSha);

        if (
          input.outcome === "ci_passed" &&
          !isNewHeadSha &&
          !input.isCompleteReevaluation &&
          row.status === "ci_failed"
        ) {
          continue; // Individual passing check cannot override an existing failure on same SHA
        }

        if (input.outcome === "ci_pending" && !isNewHeadSha && row.status !== "pr_opened") {
          continue; // Ignore redundant synchronize when head SHA did not change
        }

        const updates: Partial<typeof fixSuggestions.$inferInsert> = {
          lastEventAt: eventDate,
          updatedAt: eventDate,
        };
        if (incomingSha) {
          updates.headSha = incomingSha;
        }
        if (input.outcome === "merged") {
          updates.status = "merged";
          updates.mergedAt = row.mergedAt ?? eventDate;
          updates.closedAt = row.closedAt ?? eventDate;
        } else if (input.outcome === "closed_unmerged") {
          updates.status = "closed_unmerged";
          updates.closedAt = row.closedAt ?? eventDate;
        } else if (input.outcome === "ci_pending") {
          updates.status = "ci_pending";
          updates.ciConclusion = null;
        } else {
          updates.status = input.outcome;
          updates.ciConclusion =
            input.ciConclusion ?? (input.outcome === "ci_passed" ? "success" : "failure");
        }

        await db
          .update(fixSuggestions)
          .set(updates)
          .where(eq(fixSuggestions.id, row.id));
        updatedCount += 1;
      }
      return updatedCount;
    },
  };
}

/** Deterministic in-memory mirror of Phase4Store enforcing every SQL index, lease, IDOR & upsert invariant. */
export class InMemoryPhase4Store implements Phase4Store {
  readonly repos = new Map<string, RepositoryRecord>();
  readonly runs = new Map<string, AnalysisRunRecord>();
  readonly symbols = new Map<string, StaticSymbol[]>();
  readonly findingsMap = new Map<string, FindingRecord[]>();
  readonly sessions = new Map<string, ChatSessionRecord>();
  readonly messages = new Map<string, ChatMessageRecord[]>();
  readonly usageRows = new Map<string, LlmUsageInput & { id: string; createdAt: Date }>();
  readonly usersMap = new Map<string, UserRecord>();
  readonly userSessionsMap = new Map<string, UserSessionRecord>();
  readonly installationsMap = new Map<string, GitHubInstallationRecord>();
  readonly userInstallationLinks = new Set<string>(); // `${userId}::${installationDbId}`
  readonly installationRepoLinks = new Set<string>(); // `${installationId}::${repositoryId}`
  readonly subscriptionsMap = new Map<string, RepoSubscriptionRecord>();
  readonly deliveriesMap = new Map<string, WebhookDeliveryRecord>();
  readonly fixSuggestionsMap = new Map<string, FixSuggestionRecord>();
  readonly jobsMap = new Map<string, AnalysisJobRecord>();
  private injectedFinalizeFailure: "after_symbols" | "after_findings" | null = null;

  setNextFinalizeFailureForTest(stage: "after_symbols" | "after_findings" | null): void {
    this.injectedFinalizeFailure = stage;
  }

  async upsertRepository(input: {
    githubRepoId?: number | null;
    owner: string;
    name: string;
    isPrivate?: boolean;
    defaultBranch?: string | null;
  }): Promise<RepositoryRecord> {
    const owner = input.owner.toLowerCase();
    const name = input.name.toLowerCase();

    for (const r of this.repos.values()) {
      if (
        (input.githubRepoId != null && r.githubRepoId === input.githubRepoId) ||
        (r.owner === owner && r.name === name)
      ) {
        r.isPrivate = Boolean(input.isPrivate);
        r.defaultBranch = input.defaultBranch ?? r.defaultBranch;
        return { ...r };
      }
    }

    const rec: RepositoryRecord = {
      id: crypto.randomUUID(),
      githubRepoId: input.githubRepoId ?? null,
      owner,
      name,
      isPrivate: Boolean(input.isPrivate),
      defaultBranch: input.defaultBranch ?? null,
    };
    this.repos.set(rec.id, rec);
    return { ...rec };
  }

  async acquireOrReuseAnalysisRun(input: {
    repositoryId: string;
    commitSha: string;
    scoringVersion: string;
    analyzerVersion: string;
    isPrivate?: boolean;
    triggeredByUserId?: string | null;
    bypassCache?: boolean;
    leaseDurationMs?: number;
    nowMs?: number;
  }): Promise<AcquireRunResult> {
    const nowMs = input.nowMs ?? Date.now();
    const now = new Date(nowMs);
    const leaseMs = input.leaseDurationMs ?? 30_000;

    const matching = Array.from(this.runs.values()).filter(
      (r) =>
        r.repositoryId === input.repositoryId &&
        r.commitSha === input.commitSha &&
        r.scoringVersion === input.scoringVersion &&
        r.analyzerVersion === input.analyzerVersion &&
        (input.isPrivate
          ? Boolean(input.triggeredByUserId) &&
            r.isPrivate &&
            r.triggeredByUserId === input.triggeredByUserId
          : !r.isPrivate)
    );
    const maxAttempt = matching.reduce((m, r) => Math.max(m, r.attemptCount), 0);
    const active = matching.find((r) =>
      ["queued", "running", "completed", "partial"].includes(r.status)
    );

    if (active) {
      if (!input.bypassCache && (active.status === "completed" || active.status === "partial")) {
        return { action: "reused", run: { ...active } };
      }
      if (active.status === "queued" || active.status === "running") {
        if (active.leaseExpiresAt && active.leaseExpiresAt.getTime() > nowMs) {
          return { action: "in_flight", run: { ...active } };
        }
        active.status = "failed";
        active.errorCode = "LEASE_EXPIRED";
        active.errorMessage = "Previous indexing lease expired cleanly before completion.";
        active.completedAt = now;
      } else if (input.bypassCache) {
        active.status = "superseded";
      }
    }

    const fresh: AnalysisRunRecord = {
      id: crypto.randomUUID(),
      repositoryId: input.repositoryId,
      commitSha: input.commitSha,
      scoringVersion: input.scoringVersion,
      analyzerVersion: input.analyzerVersion,
      status: "running",
      attemptCount: maxAttempt + 1,
      isPrivate: Boolean(input.isPrivate),
      triggeredByUserId: input.triggeredByUserId ?? null,
      healthScore: null,
      riskScore: null,
      securityScore: null,
      osvSummaryJson: {},
      metricsJson: {},
      partialReasons: [],
      errorCode: null,
      errorMessage: null,
      leaseExpiresAt: new Date(nowMs + leaseMs),
      completedAt: null,
      createdAt: now,
    };
    this.runs.set(fresh.id, fresh);
    return { action: "acquired", run: { ...fresh } };
  }

  async finalizeAnalysisRun(input: {
    runId: string;
    status: "completed" | "partial";
    healthScore?: number | null;
    riskScore?: number | null;
    securityScore?: number | null;
    osvSummaryJson?: Record<string, unknown>;
    metricsJson: Record<string, unknown>;
    partialReasons: string[];
    symbols: StaticSymbol[];
    findingsList: StaticFinding[];
    nowMs?: number;
  }): Promise<AnalysisRunRecord> {
    const run = this.runs.get(input.runId);
    if (!run) throw new Error("Run not found");

    try {
      this.symbols.set(input.runId, input.symbols.slice(0, MAX_DB_SYMBOLS_PER_RUN));
      if (this.injectedFinalizeFailure === "after_symbols") {
        this.injectedFinalizeFailure = null;
        throw new Error("Simulated mid-finalization failure after symbols insert");
      }

      const existingFindings = this.findingsMap.get(input.runId) || [];
      const byId = new Set(existingFindings.map((f) => f.evidenceId));
      for (const f of input.findingsList) {
        if (byId.has(f.id)) continue;
        byId.add(f.id);
        existingFindings.push({
          id: crypto.randomUUID(),
          analysisRunId: input.runId,
          evidenceId: f.id,
          source: f.source,
          evidenceLevel: f.evidenceLevel,
          severity: f.severity,
          title: f.title,
          filePath: f.filePath,
          startLine: f.startLine,
          endLine: f.endLine,
          metadataJson: { ruleId: f.ruleId, maskedSnippet: f.maskedSnippet },
          aiTriageJson: null,
        });
      }
      this.findingsMap.set(input.runId, existingFindings);
      if (this.injectedFinalizeFailure === "after_findings") {
        this.injectedFinalizeFailure = null;
        throw new Error("Simulated mid-finalization failure after findings insert");
      }

      run.status = input.status;
      run.healthScore = input.healthScore ?? null;
      run.riskScore = input.riskScore ?? null;
      run.securityScore = input.securityScore ?? null;
      run.osvSummaryJson = input.osvSummaryJson ?? {};
      run.metricsJson = input.metricsJson;
      run.partialReasons = input.partialReasons;
      run.completedAt = new Date(input.nowMs ?? Date.now());

      // Enforce per-repository 50-snapshot retention cap cleanly per tenant/visibility
      const matchingScope = Array.from(this.runs.values())
        .filter(
          (r) =>
            r.repositoryId === run.repositoryId &&
            (r.status === "completed" || r.status === "partial") &&
            (run.isPrivate && run.triggeredByUserId
              ? r.isPrivate && r.triggeredByUserId === run.triggeredByUserId
              : !r.isPrivate)
        )
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      for (const surplus of matchingScope.slice(RETENTION_POLICY.maxSnapshotsPerRepo)) {
        this.runs.delete(surplus.id);
        this.symbols.delete(surplus.id);
        this.findingsMap.delete(surplus.id);
        for (const [sessId, sess] of Array.from(this.sessions.entries())) {
          if (sess.analysisRunId === surplus.id) {
            this.sessions.delete(sessId);
            this.messages.delete(sessId);
          }
        }
      }

      return { ...run };
    } catch (err) {
      this.symbols.delete(input.runId);
      this.findingsMap.delete(input.runId);
      run.status = "failed";
      run.errorCode = "FINALIZE_FAILED";
      run.errorMessage =
        err instanceof Error ? err.message.slice(0, 400) : "Finalization failed";
      run.completedAt = new Date(input.nowMs ?? Date.now());
      throw err;
    }
  }

  async failAnalysisRun(input: {
    runId: string;
    errorCode: string;
    errorMessage: string;
    nowMs?: number;
  }): Promise<void> {
    const run = this.runs.get(input.runId);
    if (!run) return;
    run.status = "failed";
    run.errorCode = input.errorCode;
    run.errorMessage = input.errorMessage.slice(0, 400);
    run.completedAt = new Date(input.nowMs ?? Date.now());
  }

  async getLatestUsableRun(input: {
    repositoryId: string;
    commitSha: string;
    scoringVersion?: string;
    analyzerVersion?: string;
    userId?: string | null;
  }): Promise<AnalysisRunRecord | null> {
    const candidates = Array.from(this.runs.values())
      .filter(
        (r) =>
          r.repositoryId === input.repositoryId &&
          r.commitSha === input.commitSha &&
          (r.status === "completed" || r.status === "partial") &&
          (!r.isPrivate || (Boolean(input.userId) && r.triggeredByUserId === input.userId)) &&
          (!input.scoringVersion || r.scoringVersion === input.scoringVersion) &&
          (!input.analyzerVersion || r.analyzerVersion === input.analyzerVersion)
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return candidates[0] ? { ...candidates[0] } : null;
  }

  async searchSymbolsInRun(analysisRunId: string, query: string, limit = 30): Promise<StaticSymbol[]> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const list = this.symbols.get(analysisRunId) || [];
    return list
      .filter((s) => s.name.toLowerCase().includes(q))
      .slice(0, Math.max(1, Math.min(50, limit)));
  }

  async getFindingsInRun(analysisRunId: string, filePath?: string | null): Promise<FindingRecord[]> {
    const list = this.findingsMap.get(analysisRunId) || [];
    return filePath ? list.filter((f) => f.filePath === filePath) : [...list];
  }

  async getFindingByEvidenceId(analysisRunId: string, evidenceId: string): Promise<FindingRecord | null> {
    const list = this.findingsMap.get(analysisRunId) || [];
    return list.find((f) => f.evidenceId === evidenceId) || null;
  }

  async saveFindingTriage(
    analysisRunId: string,
    evidenceId: string,
    triageJson: Record<string, unknown>
  ): Promise<boolean> {
    const list = this.findingsMap.get(analysisRunId) || [];
    const target = list.find((f) => f.evidenceId === evidenceId);
    if (!target) return false;
    target.aiTriageJson = triageJson;
    return true;
  }

  async createChatSession(input: {
    analysisRunId: string;
    userId?: string | null;
    anonTokenHash: string;
    model: string | null;
    promptVersion: string;
  }): Promise<ChatSessionRecord> {
    const rec: ChatSessionRecord = {
      id: crypto.randomUUID(),
      analysisRunId: input.analysisRunId,
      userId: input.userId ?? null,
      anonTokenHash: input.anonTokenHash,
      model: input.model,
      promptVersion: input.promptVersion,
      turnCount: 0,
      tokensUsed: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.sessions.set(rec.id, rec);
    return { ...rec };
  }

  async verifyAndLoadChatSession(
    sessionId: string,
    sessionToken: string
  ): Promise<ChatSessionRecord | null> {
    const rec = this.sessions.get(sessionId);
    if (!rec) return null;
    if (!verifySessionTokenHash(rec.anonTokenHash, sessionToken)) return null;
    return { ...rec };
  }

  async getRecentMessages(sessionId: string, limit = 6): Promise<ChatMessageRecord[]> {
    const list = this.messages.get(sessionId) || [];
    return list.slice(-Math.max(1, limit)).map((m) => ({ ...m }));
  }

  async appendChatTurn(input: {
    sessionId: string;
    userContent: string;
    assistantContent: string;
    citationsJson: Array<Record<string, unknown>>;
    tokensDelta: number;
    model: string;
    promptVersion: string;
  }): Promise<{ turnCount: number; tokensUsed: number }> {
    const list = this.messages.get(input.sessionId) || [];
    const now = Date.now();
    list.push(
      {
        id: crypto.randomUUID(),
        sessionId: input.sessionId,
        role: "user",
        content: input.userContent,
        citationsJson: [],
        createdAt: new Date(now),
      },
      {
        id: crypto.randomUUID(),
        sessionId: input.sessionId,
        role: "assistant",
        content: input.assistantContent,
        citationsJson: input.citationsJson,
        createdAt: new Date(now + 1),
      }
    );
    this.messages.set(input.sessionId, list);
    const sess = this.sessions.get(input.sessionId)!;
    sess.turnCount += 1;
    sess.tokensUsed += Math.max(0, Math.trunc(input.tokensDelta));
    sess.model = input.model;
    sess.promptVersion = input.promptVersion;
    sess.updatedAt = new Date();
    return { turnCount: sess.turnCount, tokensUsed: sess.tokensUsed };
  }

  async upsertLlmUsage(input: LlmUsageInput): Promise<void> {
    const existing = this.usageRows.get(input.invocationId);
    if (!existing) {
      this.usageRows.set(input.invocationId, {
        ...input,
        id: crypto.randomUUID(),
        createdAt: new Date(),
      });
      return;
    }
    existing.inputTokens = Math.max(existing.inputTokens, Math.trunc(input.inputTokens));
    existing.outputTokens = Math.max(existing.outputTokens, Math.trunc(input.outputTokens));
    existing.costMicrodollars = Math.max(
      existing.costMicrodollars,
      Math.trunc(input.costMicrodollars)
    );
    existing.latencyMs = Math.max(existing.latencyMs, Math.trunc(input.latencyMs));
  }

  async upsertUser(input: { githubUserId: number; login: string }): Promise<UserRecord> {
    for (const u of this.usersMap.values()) {
      if (u.githubUserId === input.githubUserId) {
        u.login = input.login;
        u.updatedAt = new Date();
        return { ...u };
      }
    }
    const now = new Date();
    const rec: UserRecord = {
      id: crypto.randomUUID(),
      githubUserId: input.githubUserId,
      login: input.login,
      aiCodeConsent: false,
      osvLookupConsent: true,
      deterministicOnly: false,
      createdAt: now,
      updatedAt: now,
    };
    this.usersMap.set(rec.id, rec);
    return { ...rec };
  }

  async getUserById(userId: string): Promise<UserRecord | null> {
    const u = this.usersMap.get(userId);
    return u ? { ...u } : null;
  }

  async updateUserPrivacyPreferences(
    userId: string,
    prefs: { aiCodeConsent?: boolean; osvLookupConsent?: boolean; deterministicOnly?: boolean }
  ): Promise<UserRecord | null> {
    const u = this.usersMap.get(userId);
    if (!u) return null;
    if (typeof prefs.aiCodeConsent === "boolean") u.aiCodeConsent = prefs.aiCodeConsent;
    if (typeof prefs.osvLookupConsent === "boolean") u.osvLookupConsent = prefs.osvLookupConsent;
    if (typeof prefs.deterministicOnly === "boolean") u.deterministicOnly = prefs.deterministicOnly;
    u.updatedAt = new Date();
    return { ...u };
  }

  async createUserSession(input: {
    id?: string;
    userId: string;
    tokenHash: string;
    encryptedOauthToken?: string | null;
    oauthTokenUpdatedAt?: Date | null;
    expiresAt: Date;
  }): Promise<UserSessionRecord> {
    const rec: UserSessionRecord = {
      id: input.id || crypto.randomUUID(),
      userId: input.userId,
      tokenHash: input.tokenHash,
      encryptedOauthToken: input.encryptedOauthToken ?? null,
      oauthTokenUpdatedAt: input.oauthTokenUpdatedAt ?? null,
      expiresAt: input.expiresAt,
      revokedAt: null,
      createdAt: new Date(),
    };
    this.userSessionsMap.set(rec.id, rec);
    return { ...rec };
  }

  async getActiveUserSession(sessionId: string, tokenHash: string, nowMs = Date.now()) {
    const sess = this.userSessionsMap.get(sessionId);
    if (!sess || sess.revokedAt !== null || sess.expiresAt.getTime() <= nowMs) return null;
    if (sess.tokenHash !== tokenHash) return null;
    const user = this.usersMap.get(sess.userId);
    if (!user) return null;
    return { session: { ...sess }, user: { ...user } };
  }

  async revokeUserSession(sessionId: string): Promise<void> {
    const sess = this.userSessionsMap.get(sessionId);
    if (sess) {
      sess.revokedAt = new Date();
      sess.encryptedOauthToken = null;
      sess.oauthTokenUpdatedAt = null;
    }
  }

  async revokeAllUserSessions(userId: string): Promise<void> {
    for (const sess of this.userSessionsMap.values()) {
      if (sess.userId === userId && !sess.revokedAt) {
        sess.revokedAt = new Date();
        sess.encryptedOauthToken = null;
        sess.oauthTokenUpdatedAt = null;
      }
    }
  }

  async syncUserInstallations(
    userId: string,
    list: Array<{
      installationId: number;
      accountId: number;
      accountType: "User" | "Organization";
      accountLogin: string;
      permissions: Record<string, string>;
      suspendedAt: Date | null;
      repositories: Array<{
        githubRepoId: number;
        owner: string;
        name: string;
        isPrivate: boolean;
        defaultBranch: string | null;
      }>;
    }>,
    options?: { complete?: boolean }
  ) {
    const out: Array<{ installation: GitHubInstallationRecord; repositories: RepositoryRecord[] }> = [];
    const syncedDbIds = new Set<string>();
    for (const item of list) {
      let existingInst: GitHubInstallationRecord | null = null;
      for (const inst of this.installationsMap.values()) {
        if (inst.installationId === item.installationId) {
          existingInst = inst;
          break;
        }
      }
      const wasInactive = Boolean(existingInst?.revokedAt || existingInst?.suspendedAt);
      const hadLink = existingInst
        ? this.userInstallationLinks.has(`${userId}::${existingInst.id}`)
        : false;
      const restoredAccess = (!hadLink || wasInactive) && !item.suspendedAt;

      if (!existingInst) {
        existingInst = {
          id: crypto.randomUUID(),
          installationId: item.installationId,
          accountId: item.accountId,
          accountType: item.accountType,
          accountLogin: item.accountLogin,
          permissionsJson: item.permissions,
          suspendedAt: item.suspendedAt,
          revokedAt: null,
          createdAt: new Date(),
        };
        this.installationsMap.set(existingInst.id, existingInst);
      } else {
        existingInst.accountId = item.accountId;
        existingInst.accountType = item.accountType;
        existingInst.accountLogin = item.accountLogin;
        existingInst.permissionsJson = item.permissions;
        existingInst.suspendedAt = item.suspendedAt;
        existingInst.revokedAt = null;
      }

      syncedDbIds.add(existingInst.id);
      this.userInstallationLinks.add(`${userId}::${existingInst.id}`);

      for (const key of Array.from(this.installationRepoLinks)) {
        if (key.startsWith(`${existingInst.id}::`)) {
          this.installationRepoLinks.delete(key);
        }
      }

      const linkedRepos: RepositoryRecord[] = [];
      for (const rInput of item.repositories) {
        const repoRec = await this.upsertRepository(rInput);
        this.installationRepoLinks.add(`${existingInst.id}::${repoRec.id}`);
        linkedRepos.push(repoRec);

        for (const sub of this.subscriptionsMap.values()) {
          if (sub.userId === userId && sub.repositoryId === repoRec.id) {
            sub.installationId = existingInst.id;
            if (restoredAccess) {
              sub.lastScannedAt = null;
            }
          }
        }
      }

      out.push({ installation: { ...existingInst }, repositories: linkedRepos });
    }

    if (options?.complete === true) {
      for (const linkKey of Array.from(this.userInstallationLinks)) {
        const [uid, instDbId] = linkKey.split("::");
        if (uid === userId && !syncedDbIds.has(instDbId)) {
          this.userInstallationLinks.delete(linkKey);
        }
      }
    }

    return out;
  }

  async listUserInstallations(userId: string) {
    const out: Array<{ installation: GitHubInstallationRecord; repositories: RepositoryRecord[] }> = [];
    for (const inst of this.installationsMap.values()) {
      if (!this.userInstallationLinks.has(`${userId}::${inst.id}`)) continue;
      const linked: RepositoryRecord[] = [];
      for (const key of this.installationRepoLinks) {
        if (key.startsWith(`${inst.id}::`)) {
          const repoId = key.split("::")[1];
          const r = this.repos.get(repoId);
          if (r) linked.push({ ...r });
        }
      }
      out.push({ installation: { ...inst }, repositories: linked });
    }
    return out;
  }

  async getAuthorizedInstallationForRepo(userId: string, owner: string, name: string) {
    const lowerOwner = owner.toLowerCase();
    const lowerName = name.toLowerCase();
    for (const inst of this.installationsMap.values()) {
      if (
        !this.userInstallationLinks.has(`${userId}::${inst.id}`) ||
        inst.suspendedAt !== null ||
        inst.revokedAt !== null
      ) {
        continue;
      }
      for (const key of this.installationRepoLinks) {
        if (!key.startsWith(`${inst.id}::`)) continue;
        const repoId = key.split("::")[1];
        const repo = this.repos.get(repoId);
        if (repo && repo.owner === lowerOwner && repo.name === lowerName) {
          return { installation: { ...inst }, repository: { ...repo } };
        }
      }
    }
    return null;
  }

  async markInstallationStatus(
    installationId: number,
    status: { suspendedAt?: Date | null; revokedAt?: Date | null }
  ): Promise<void> {
    for (const inst of this.installationsMap.values()) {
      if (inst.installationId === installationId) {
        if ("suspendedAt" in status) inst.suspendedAt = status.suspendedAt ?? null;
        if ("revokedAt" in status) inst.revokedAt = status.revokedAt ?? null;
      }
    }
  }

  async upsertRepoSubscription(input: {
    userId: string;
    repositoryId: string;
    installationId?: string | null;
    deterministicOnly: boolean;
    allowOsvLookup: boolean;
    cadence: "daily" | "manual";
  }): Promise<RepoSubscriptionRecord> {
    for (const sub of this.subscriptionsMap.values()) {
      if (sub.userId === input.userId && sub.repositoryId === input.repositoryId) {
        sub.installationId = input.installationId ?? null;
        sub.deterministicOnly = input.deterministicOnly;
        sub.allowOsvLookup = input.allowOsvLookup;
        sub.cadence = input.cadence;
        return { ...sub };
      }
    }
    const rec: RepoSubscriptionRecord = {
      id: crypto.randomUUID(),
      userId: input.userId,
      repositoryId: input.repositoryId,
      installationId: input.installationId ?? null,
      deterministicOnly: input.deterministicOnly,
      allowOsvLookup: input.allowOsvLookup,
      cadence: input.cadence,
      lastScannedAt: null,
      createdAt: new Date(),
    };
    this.subscriptionsMap.set(rec.id, rec);
    return { ...rec };
  }

  async listDueScheduledSubscriptions(limit: number, cutoffMs: number) {
    const due: Array<{
      subscription: RepoSubscriptionRecord;
      user: UserRecord;
      repository: RepositoryRecord;
      installation: GitHubInstallationRecord | null;
    }> = [];
    const sorted = Array.from(this.subscriptionsMap.values())
      .filter(
        (s) =>
          s.cadence === "daily" &&
          (s.lastScannedAt === null || s.lastScannedAt.getTime() <= cutoffMs)
      )
      .sort(
        (a, b) =>
          (a.lastScannedAt?.getTime() ?? 0) - (b.lastScannedAt?.getTime() ?? 0)
      );

    for (const sub of sorted.slice(0, Math.max(1, limit))) {
      const user = this.usersMap.get(sub.userId);
      const repo = this.repos.get(sub.repositoryId);
      if (!user || !repo) continue;
      const inst = sub.installationId ? this.installationsMap.get(sub.installationId) || null : null;
      due.push({
        subscription: { ...sub },
        user: { ...user },
        repository: { ...repo },
        installation: inst ? { ...inst } : null,
      });
    }
    return due;
  }

  async markSubscriptionScanned(subscriptionId: string, nowMs: number): Promise<void> {
    const sub = this.subscriptionsMap.get(subscriptionId);
    if (sub) sub.lastScannedAt = new Date(nowMs);
  }

  async getRepoHistorySnapshots(input: {
    owner: string;
    name: string;
    userId?: string | null;
    limit?: number;
  }) {
    const lowerOwner = input.owner.toLowerCase();
    const lowerName = input.name.toLowerCase();
    const repo = Array.from(this.repos.values()).find(
      (r) => r.owner === lowerOwner && r.name === lowerName
    );
    if (!repo) return [];

    const limit = Math.max(1, Math.min(RETENTION_POLICY.maxSnapshotsPerRepo, input.limit ?? 20));
    const runs = Array.from(this.runs.values())
      .filter(
        (r) =>
          r.repositoryId === repo.id &&
          (r.status === "completed" || r.status === "partial") &&
          (!r.isPrivate || (input.userId && r.triggeredByUserId === input.userId))
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);

    return runs.map((r) => ({
      run: { ...r },
      findings: (this.findingsMap.get(r.id) || []).map((f) => ({ ...f })),
    }));
  }

  async deleteRepositoryHistoryForUser(userId: string, owner: string, name: string) {
    const lowerOwner = owner.toLowerCase();
    const lowerName = name.toLowerCase();
    const repo = Array.from(this.repos.values()).find(
      (r) => r.owner === lowerOwner && r.name === lowerName
    );
    if (!repo) return { deletedRunsCount: 0 };

    let deletedRunsCount = 0;
    for (const [runId, r] of Array.from(this.runs.entries())) {
      if (r.repositoryId === repo.id && r.triggeredByUserId === userId) {
        this.runs.delete(runId);
        this.symbols.delete(runId);
        this.findingsMap.delete(runId);
        for (const [sessId, sess] of Array.from(this.sessions.entries())) {
          if (sess.analysisRunId === runId) {
            this.sessions.delete(sessId);
            this.messages.delete(sessId);
          }
        }
        deletedRunsCount += 1;
      }
    }
    for (const [subId, sub] of Array.from(this.subscriptionsMap.entries())) {
      if (sub.repositoryId === repo.id && sub.userId === userId) {
        this.subscriptionsMap.delete(subId);
      }
    }
    return { deletedRunsCount };
  }

  async deleteAllUserAccountData(userId: string) {
    for (const [sid, s] of Array.from(this.userSessionsMap.entries())) {
      if (s.userId === userId) {
        s.encryptedOauthToken = null;
        s.oauthTokenUpdatedAt = null;
        this.userSessionsMap.delete(sid);
      }
    }
    for (const [fid, f] of Array.from(this.fixSuggestionsMap.entries())) {
      if (f.userId === userId) this.fixSuggestionsMap.delete(fid);
    }
    for (const [subId, sub] of Array.from(this.subscriptionsMap.entries())) {
      if (sub.userId === userId) this.subscriptionsMap.delete(subId);
    }
    let deletedRunsCount = 0;
    for (const [runId, r] of Array.from(this.runs.entries())) {
      if (r.triggeredByUserId === userId) {
        this.runs.delete(runId);
        this.symbols.delete(runId);
        this.findingsMap.delete(runId);
        for (const [sessId, sess] of Array.from(this.sessions.entries())) {
          if (sess.analysisRunId === runId) {
            this.sessions.delete(sessId);
            this.messages.delete(sessId);
          }
        }
        deletedRunsCount += 1;
      }
    }
    for (const linkKey of Array.from(this.userInstallationLinks)) {
      if (linkKey.startsWith(`${userId}::`)) {
        this.userInstallationLinks.delete(linkKey);
      }
    }
    this.usersMap.delete(userId);
    return { deletedRunsCount };
  }

  async pruneExpiredRetentionData(
    nowMs = Date.now(),
    batchLimit = RETENTION_POLICY.defaultBatchLimit
  ) {
    const cap = normalizeRetentionBatchLimit(batchLimit);
    const chatCutoffMs = nowMs - RETENTION_POLICY.chatRetentionDays * 86_400_000;
    const runCutoffMs = nowMs - RETENTION_POLICY.historyRetentionDays * 86_400_000;
    const jobCutoffMs = nowMs - RETENTION_POLICY.analysisJobRetentionDays * 86_400_000;
    const webhookCutoffMs = nowMs - RETENTION_POLICY.webhookDeliveryRetentionDays * 86_400_000;
    const usageCutoffMs = nowMs - RETENTION_POLICY.llmUsageRetentionDays * 86_400_000;

    let deletedChatSessionsCount = 0;
    for (const [sessId, sess] of Array.from(this.sessions.entries())) {
      if (deletedChatSessionsCount >= cap) break;
      if (sess.updatedAt.getTime() < chatCutoffMs) {
        this.sessions.delete(sessId);
        this.messages.delete(sessId);
        deletedChatSessionsCount += 1;
      }
    }

    let deletedRunsCount = 0;
    for (const [runId, run] of Array.from(this.runs.entries())) {
      if (deletedRunsCount >= cap) break;
      if (run.createdAt.getTime() < runCutoffMs) {
        this.runs.delete(runId);
        this.symbols.delete(runId);
        this.findingsMap.delete(runId);
        for (const [sessId, sess] of Array.from(this.sessions.entries())) {
          if (sess.analysisRunId === runId) {
            this.sessions.delete(sessId);
            this.messages.delete(sessId);
          }
        }
        deletedRunsCount += 1;
      }
    }

    let deletedAnalysisJobsCount = 0;
    for (const [jobId, job] of Array.from(this.jobsMap.entries())) {
      if (deletedAnalysisJobsCount >= cap) break;
      const isTerminal =
        job.status === "completed" || job.status === "failed" || job.status === "superseded";
      if (!isTerminal) continue;
      if (job.createdAt.getTime() >= jobCutoffMs) continue;
      if (job.completedAt && job.completedAt.getTime() >= jobCutoffMs) continue;
      this.jobsMap.delete(jobId);
      deletedAnalysisJobsCount += 1;
    }

    const activeDeliveryIds = new Set<string>();
    for (const job of this.jobsMap.values()) {
      if ((job.status === "queued" || job.status === "running") && job.deliveryId) {
        activeDeliveryIds.add(job.deliveryId);
      }
    }

    let deletedWebhookDeliveriesCount = 0;
    for (const [deliveryId, rec] of Array.from(this.deliveriesMap.entries())) {
      if (deletedWebhookDeliveriesCount >= cap) break;
      const isTerminal =
        rec.status === "processed" || rec.status === "ignored" || rec.status === "failed";
      if (!isTerminal) continue;
      if (rec.receivedAt.getTime() >= webhookCutoffMs) continue;
      if (activeDeliveryIds.has(deliveryId)) continue;
      this.deliveriesMap.delete(deliveryId);
      for (const job of this.jobsMap.values()) {
        if (job.deliveryId === deliveryId) {
          job.deliveryId = null;
        }
      }
      deletedWebhookDeliveriesCount += 1;
    }

    let deletedLlmUsageCount = 0;
    for (const [invId, usage] of Array.from(this.usageRows.entries())) {
      if (deletedLlmUsageCount >= cap) break;
      if (usage.createdAt.getTime() < usageCutoffMs) {
        this.usageRows.delete(invId);
        deletedLlmUsageCount += 1;
      }
    }

    return {
      deletedRunsCount,
      deletedChatSessionsCount,
      deletedWebhookDeliveriesCount,
      deletedAnalysisJobsCount,
      deletedLlmUsageCount,
    };
  }

  async recordWebhookDeliveryIfNew(input: {
    deliveryId: string;
    installationId: number | null;
    eventType: string;
    status: WebhookDeliveryRecord["status"];
    nowMs?: number;
  }) {
    const existing = this.deliveriesMap.get(input.deliveryId);
    if (existing) {
      return { inserted: false, record: { ...existing } };
    }
    const rec: WebhookDeliveryRecord = {
      deliveryId: input.deliveryId,
      installationId: input.installationId,
      eventType: input.eventType,
      status: input.status,
      receivedAt: new Date(input.nowMs ?? Date.now()),
    };
    this.deliveriesMap.set(rec.deliveryId, rec);
    return { inserted: true, record: { ...rec } };
  }

  async reclaimWebhookDelivery(
    deliveryId: string,
    nowMs = Date.now(),
    staleAcceptedAgeMs = 15_000
  ) {
    const existing = this.deliveriesMap.get(deliveryId);
    if (!existing) return { reclaimed: false, record: null };
    const staleCutoffMs = nowMs - Math.max(1_000, staleAcceptedAgeMs);
    if (
      existing.status === "failed" ||
      (existing.status === "accepted" && existing.receivedAt.getTime() <= staleCutoffMs)
    ) {
      existing.status = "accepted";
      existing.receivedAt = new Date(nowMs);
      return { reclaimed: true, record: { ...existing } };
    }
    return { reclaimed: false, record: { ...existing } };
  }

  async updateWebhookDeliveryStatus(
    deliveryId: string,
    status: WebhookDeliveryRecord["status"]
  ) {
    const existing = this.deliveriesMap.get(deliveryId);
    if (existing) existing.status = status;
  }

  async getAnalysisJobByDeliveryId(deliveryId: string) {
    for (const job of this.jobsMap.values()) {
      if (job.deliveryId === deliveryId) return { ...job };
    }
    return null;
  }

  async getInstallationByGitHubId(installationId: number) {
    for (const inst of this.installationsMap.values()) {
      if (inst.installationId === installationId) return { ...inst };
    }
    return null;
  }

  async applyInstallationWebhookEvent(input: {
    action: string;
    installationId: number;
    accountId?: number;
    accountType?: "User" | "Organization";
    accountLogin?: string;
    permissions?: Record<string, string>;
    suspendedAt?: Date | null;
    revokedAt?: Date | null;
    repositoriesAdded?: Array<{
      githubRepoId: number;
      owner: string;
      name: string;
      isPrivate: boolean;
      defaultBranch: string | null;
    }>;
    repositoriesRemoved?: Array<{
      githubRepoId: number;
      owner: string;
      name: string;
    }>;
  }) {
    let existing: GitHubInstallationRecord | null = null;
    for (const inst of this.installationsMap.values()) {
      if (inst.installationId === input.installationId) {
        existing = inst;
        break;
      }
    }

    if (input.action === "deleted") {
      if (existing) existing.revokedAt = input.revokedAt ?? new Date();
      return;
    }
    if (input.action === "suspend") {
      if (existing) existing.suspendedAt = input.suspendedAt ?? new Date();
      return;
    }
    if (input.action === "unsuspend") {
      if (existing) existing.suspendedAt = null;
      return;
    }

    if (!existing && typeof input.accountId === "number" && input.accountLogin) {
      existing = {
        id: crypto.randomUUID(),
        installationId: input.installationId,
        accountId: input.accountId,
        accountType: input.accountType || "User",
        accountLogin: input.accountLogin,
        permissionsJson: input.permissions || {},
        suspendedAt: input.suspendedAt ?? null,
        revokedAt: null,
        createdAt: new Date(),
      };
      this.installationsMap.set(existing.id, existing);
    } else if (existing && input.permissions) {
      existing.permissionsJson = input.permissions;
      existing.revokedAt = null;
    }

    if (!existing) return;

    for (const r of input.repositoriesAdded || []) {
      const repoRec = await this.upsertRepository(r);
      this.installationRepoLinks.add(`${existing.id}::${repoRec.id}`);
    }
    for (const rem of input.repositoriesRemoved || []) {
      const lowerOwner = rem.owner.toLowerCase();
      const lowerName = rem.name.toLowerCase();
      for (const r of this.repos.values()) {
        if (r.owner === lowerOwner && r.name === lowerName) {
          this.installationRepoLinks.delete(`${existing.id}::${r.id}`);
        }
      }
    }
  }

  async enqueueAnalysisJob(input: {
    deliveryId: string | null;
    repositoryId: string;
    installationId: number | null;
    jobType?: "pr_review" | "repo_rescan";
    commitSha: string;
    baseSha?: string | null;
    prNumber?: number | null;
    maxAttempts?: number;
    nowMs?: number;
  }): Promise<{ action: "enqueued" | "duplicate"; job: AnalysisJobRecord }> {
    const now = new Date(input.nowMs ?? Date.now());

    for (const job of this.jobsMap.values()) {
      if (
        job.repositoryId === input.repositoryId &&
        job.commitSha === input.commitSha &&
        job.prNumber === (input.prNumber ?? null) &&
        (job.status === "queued" || job.status === "running")
      ) {
        return { action: "duplicate", job: { ...job } };
      }
    }

    const created: AnalysisJobRecord = {
      id: crypto.randomUUID(),
      deliveryId: input.deliveryId,
      repositoryId: input.repositoryId,
      installationId: input.installationId,
      jobType: input.jobType || "pr_review",
      commitSha: input.commitSha,
      baseSha: input.baseSha ?? null,
      prNumber: input.prNumber ?? null,
      status: "queued",
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 3,
      checkpointJson: {},
      errorCode: null,
      errorMessage: null,
      heartbeatAt: null,
      leaseExpiresAt: null,
      nextRetryAt: null,
      completedAt: null,
      createdAt: now,
    };
    this.jobsMap.set(created.id, created);

    if (typeof input.prNumber === "number") {
      try {
        for (const job of this.jobsMap.values()) {
          if (
            job.id !== created.id &&
            job.repositoryId === input.repositoryId &&
            job.prNumber === input.prNumber &&
            job.status === "queued" &&
            job.commitSha !== input.commitSha
          ) {
            job.status = "superseded";
            job.completedAt = now;
          }
        }
      } catch {
        // Safe fallback: `isLatestPrJob` rejects older jobs by createdAt.
      }
    }
    return { action: "enqueued", job: { ...created } };
  }

  async getAnalysisJobById(jobId: string) {
    const job = this.jobsMap.get(jobId);
    return job ? { ...job } : null;
  }

  async getRepositoryById(repositoryId: string) {
    const repo = this.repos.get(repositoryId);
    return repo ? { ...repo } : null;
  }

  async claimAnalysisJob(input: {
    jobId?: string;
    leaseDurationMs?: number;
    nowMs?: number;
  }) {
    const nowMs = input.nowMs ?? Date.now();
    const now = new Date(nowMs);
    const leaseMs = input.leaseDurationMs ?? 8_000;

    let target: AnalysisJobRecord | undefined;
    if (input.jobId) {
      target = this.jobsMap.get(input.jobId);
      if (!target) return { claimed: false as const, reason: "not_found" as const };
    } else {
      const candidates = Array.from(this.jobsMap.values())
        .filter(
          (j) =>
            (j.status === "queued" && (!j.nextRetryAt || j.nextRetryAt.getTime() <= nowMs)) ||
            (j.status === "running" && j.leaseExpiresAt && j.leaseExpiresAt.getTime() <= nowMs)
        )
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      target = candidates[0];
      if (!target) return { claimed: false as const, reason: "not_found" as const };
    }

    if (["completed", "failed", "superseded"].includes(target.status)) {
      return { claimed: false as const, reason: "terminal" as const };
    }
    if (
      target.status === "running" &&
      target.leaseExpiresAt &&
      target.leaseExpiresAt.getTime() > nowMs
    ) {
      return { claimed: false as const, reason: "not_due_or_busy" as const };
    }
    if (
      target.status === "queued" &&
      target.nextRetryAt &&
      target.nextRetryAt.getTime() > nowMs
    ) {
      return { claimed: false as const, reason: "not_due_or_busy" as const };
    }
    if (target.attempts >= target.maxAttempts) {
      target.status = "failed";
      target.errorCode = "MAX_ATTEMPTS_EXCEEDED";
      target.errorMessage = "Job exceeded maximum allowed retry attempts.";
      target.completedAt = now;
      return { claimed: false as const, reason: "exhausted" as const };
    }

    target.status = "running";
    target.attempts += 1;
    target.heartbeatAt = now;
    target.leaseExpiresAt = new Date(nowMs + leaseMs);
    target.nextRetryAt = null;
    return { claimed: true as const, job: { ...target } };
  }

  async heartbeatAnalysisJob(input: {
    jobId: string;
    leaseDurationMs?: number;
    checkpointJson?: Record<string, unknown>;
    nowMs?: number;
  }) {
    const nowMs = input.nowMs ?? Date.now();
    const job = this.jobsMap.get(input.jobId);
    if (!job || job.status !== "running") return;
    job.heartbeatAt = new Date(nowMs);
    job.leaseExpiresAt = new Date(nowMs + (input.leaseDurationMs ?? 8_000));
    if (input.checkpointJson) job.checkpointJson = input.checkpointJson;
  }

  async rescheduleAnalysisJob(input: {
    jobId: string;
    checkpointJson?: Record<string, unknown>;
    delayMs?: number;
    errorCode?: string | null;
    errorMessage?: string | null;
    nowMs?: number;
  }) {
    const nowMs = input.nowMs ?? Date.now();
    const now = new Date(nowMs);
    const job = this.jobsMap.get(input.jobId);
    if (!job) return null;
    if (input.checkpointJson) job.checkpointJson = input.checkpointJson;
    if (job.attempts >= job.maxAttempts) {
      job.status = "failed";
      job.errorCode = input.errorCode || "RETRY_EXHAUSTED";
      job.errorMessage = (input.errorMessage || "Job exhausted retry budget.").slice(0, 400);
      job.leaseExpiresAt = null;
      job.completedAt = now;
      return { ...job };
    }
    job.status = "queued";
    job.errorCode = input.errorCode ?? null;
    job.errorMessage = input.errorMessage ? input.errorMessage.slice(0, 400) : null;
    job.leaseExpiresAt = null;
    job.nextRetryAt = new Date(nowMs + Math.max(0, input.delayMs ?? 15_000));
    return { ...job };
  }

  async completeAnalysisJob(input: {
    jobId: string;
    checkpointJson?: Record<string, unknown>;
    nowMs?: number;
  }) {
    const job = this.jobsMap.get(input.jobId);
    if (!job) return;
    job.status = "completed";
    if (input.checkpointJson) job.checkpointJson = input.checkpointJson;
    job.leaseExpiresAt = null;
    job.completedAt = new Date(input.nowMs ?? Date.now());
  }

  async failAnalysisJob(input: {
    jobId: string;
    errorCode: string;
    errorMessage: string;
    checkpointJson?: Record<string, unknown>;
    nowMs?: number;
  }) {
    const job = this.jobsMap.get(input.jobId);
    if (!job) return;
    job.status = "failed";
    job.errorCode = input.errorCode;
    job.errorMessage = input.errorMessage.slice(0, 400);
    if (input.checkpointJson) job.checkpointJson = input.checkpointJson;
    job.leaseExpiresAt = null;
    job.completedAt = new Date(input.nowMs ?? Date.now());
  }

  async listRecoverableAnalysisJobs(limit: number, nowMs = Date.now()) {
    return Array.from(this.jobsMap.values())
      .filter(
        (j) =>
          (j.status === "queued" && (!j.nextRetryAt || j.nextRetryAt.getTime() <= nowMs)) ||
          (j.status === "running" && j.leaseExpiresAt && j.leaseExpiresAt.getTime() <= nowMs)
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, Math.max(1, limit))
      .map((j) => ({ ...j }));
  }

  async isLatestPrJob(jobId: string) {
    const job = this.jobsMap.get(jobId);
    if (!job || job.status === "superseded") return false;
    if (job.prNumber == null) return true;
    for (const other of this.jobsMap.values()) {
      if (
        other.id !== job.id &&
        other.repositoryId === job.repositoryId &&
        other.prNumber === job.prNumber &&
        (other.status === "queued" || other.status === "running") &&
        other.createdAt.getTime() > job.createdAt.getTime()
      ) {
        return false;
      }
    }
    return true;
  }

  async getRepoAutomationPolicy(repositoryId: string, installationId: number | null) {
    const repo = this.repos.get(repositoryId);
    const isPrivate = Boolean(repo?.isPrivate);
    const linkedUsers: UserRecord[] = [];
    if (installationId != null) {
      for (const inst of this.installationsMap.values()) {
        if (inst.installationId !== installationId) continue;
        for (const key of this.userInstallationLinks) {
          const [uid, iid] = key.split("::");
          if (iid === inst.id) {
            const u = this.usersMap.get(uid);
            if (u) linkedUsers.push(u);
          }
        }
      }
    }
    const matchingSubs: RepoSubscriptionRecord[] = [];
    for (const sub of this.subscriptionsMap.values()) {
      if (sub.repositoryId === repositoryId) {
        matchingSubs.push(sub);
        const u = this.usersMap.get(sub.userId);
        if (u && !linkedUsers.some((x) => x.id === u.id)) {
          linkedUsers.push(u);
        }
      }
    }
    const deterministicOnly =
      linkedUsers.some((u) => Boolean(u.deterministicOnly)) ||
      matchingSubs.some((s) => Boolean(s.deterministicOnly));
    const anyOsvOptOut =
      linkedUsers.some((u) => u.osvLookupConsent === false) ||
      matchingSubs.some((s) => s.allowOsvLookup === false);
    const hasExplicitAiConsent = linkedUsers.some(
      (u) => Boolean(u.aiCodeConsent) && !u.deterministicOnly
    );
    const aiAllowed = isPrivate
      ? hasExplicitAiConsent && !deterministicOnly
      : !deterministicOnly && linkedUsers.length > 0 && hasExplicitAiConsent;
    return {
      isPrivate,
      aiAllowed,
      allowOsvLookup: !anyOsvOptOut,
      deterministicOnly,
    };
  }

  async getPublicBadgeSummary(owner: string, name: string): Promise<PublicBadgeSummary> {
    const lowerOwner = owner.toLowerCase();
    const lowerName = name.toLowerCase();
    const repo = Array.from(this.repos.values()).find(
      (r) => r.owner === lowerOwner && r.name === lowerName
    );
    if (!repo || repo.isPrivate) {
      return { status: "unavailable_or_private" };
    }
    const latestRun = Array.from(this.runs.values())
      .filter(
        (r) =>
          r.repositoryId === repo.id &&
          !r.isPrivate &&
          (r.status === "completed" || r.status === "partial")
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    if (!latestRun) {
      return { status: "unavailable_or_private" };
    }
    const metrics = (latestRun.metricsJson || {}) as Record<string, any>;
    const coveragePct =
      typeof metrics.coveragePct === "number" && Number.isFinite(metrics.coveragePct)
        ? metrics.coveragePct
        : null;
    return {
      status: "available",
      repoName: `${repo.owner}/${repo.name}`,
      healthScore: latestRun.healthScore,
      riskScore: latestRun.riskScore,
      securityScore: latestRun.securityScore,
      scoringVersion: latestRun.scoringVersion,
      runStatus: latestRun.status,
      coveragePct,
      analyzedAt: (latestRun.completedAt || latestRun.createdAt).toISOString(),
    };
  }

  async upsertFixSuggestion(input: {
    repositoryId: string;
    userId: string;
    installationId?: number | null;
    analysisRunId?: string | null;
    findingKind: FixFindingKind;
    evidenceId: string;
    evidenceLevel: FixEvidenceLevel;
    targetBranch: string;
    baseCommitSha: string;
    filePath: string;
    title: string;
    rationale: string;
    diffPatch: string;
    metadataJson: Record<string, unknown>;
    nowMs?: number;
  }): Promise<{ action: "created" | "existing"; suggestion: FixSuggestionRecord }> {
    const now = new Date(input.nowMs ?? Date.now());
    const activeSet = new Set<FixSuggestionStatus>([
      "suggested",
      "pr_opening",
      "pr_opened",
      "ci_pending",
      "ci_passed",
      "ci_failed",
    ]);

    for (const row of this.fixSuggestionsMap.values()) {
      if (
        row.repositoryId === input.repositoryId &&
        row.userId === input.userId &&
        row.baseCommitSha === input.baseCommitSha &&
        row.evidenceId === input.evidenceId &&
        activeSet.has(row.status)
      ) {
        return { action: "existing", suggestion: { ...row } };
      }
    }

    const created: FixSuggestionRecord = {
      id: crypto.randomUUID(),
      repositoryId: input.repositoryId,
      userId: input.userId,
      installationId: input.installationId ?? null,
      analysisRunId: input.analysisRunId ?? null,
      findingKind: input.findingKind,
      evidenceId: input.evidenceId,
      evidenceLevel: input.evidenceLevel,
      targetBranch: input.targetBranch,
      baseCommitSha: input.baseCommitSha,
      filePath: input.filePath,
      title: input.title,
      rationale: input.rationale,
      diffPatch: input.diffPatch,
      metadataJson: { ...input.metadataJson },
      status: "suggested",
      headBranch: null,
      prNumber: null,
      prUrl: null,
      headSha: null,
      ciConclusion: null,
      errorCode: null,
      errorMessage: null,
      prLeaseExpiresAt: null,
      mergedAt: null,
      closedAt: null,
      lastEventAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.fixSuggestionsMap.set(created.id, created);

    for (const row of this.fixSuggestionsMap.values()) {
      if (
        row.id !== created.id &&
        row.repositoryId === input.repositoryId &&
        row.userId === input.userId &&
        row.evidenceId === input.evidenceId &&
        row.status === "suggested" &&
        row.baseCommitSha !== input.baseCommitSha
      ) {
        row.status = "superseded";
        row.updatedAt = now;
      }
    }
    return { action: "created", suggestion: { ...created } };
  }

  async getFixSuggestionById(id: string) {
    const row = this.fixSuggestionsMap.get(id);
    return row ? { ...row } : null;
  }

  async listFixSuggestionsByRepo(repositoryId: string, userId: string, limit = 25) {
    const cap = Math.max(1, Math.min(50, limit));
    return Array.from(this.fixSuggestionsMap.values())
      .filter((r) => r.repositoryId === repositoryId && r.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, cap)
      .map((r) => ({ ...r }));
  }

  async claimFixSuggestionForPr(input: {
    id: string;
    userId: string;
    headBranch: string;
    leaseDurationMs?: number;
    nowMs?: number;
  }) {
    const nowMs = input.nowMs ?? Date.now();
    const now = new Date(nowMs);
    const leaseMs = normalizePrClaimLeaseMs(input.leaseDurationMs);
    const leaseExpiresAt = new Date(nowMs + leaseMs);
    const expiryCutoff = nowMs - leaseMs;

    const row = this.fixSuggestionsMap.get(input.id);
    if (!row) return { claimed: false, suggestion: null, reason: "not_found" };
    if (row.userId !== input.userId) return { claimed: false, suggestion: null, reason: "forbidden" };
    if (row.prNumber != null) {
      return {
        claimed: false,
        suggestion: { ...row },
        reason: "pr_already_exists",
      };
    }

    const isExpiredOpening =
      row.status === "pr_opening" &&
      row.prNumber == null &&
      (row.prLeaseExpiresAt
        ? row.prLeaseExpiresAt.getTime() <= nowMs
        : row.updatedAt.getTime() <= expiryCutoff);

    if (row.status !== "suggested" && row.status !== "failed" && !isExpiredOpening) {
      return {
        claimed: false,
        suggestion: { ...row },
        reason: row.prNumber != null ? "pr_already_exists" : "already_in_progress",
      };
    }
    const prActive = new Set<FixSuggestionStatus>([
      "pr_opening",
      "pr_opened",
      "ci_pending",
      "ci_passed",
      "ci_failed",
    ]);
    for (const other of this.fixSuggestionsMap.values()) {
      if (
        other.id !== row.id &&
        other.repositoryId === row.repositoryId &&
        other.baseCommitSha === row.baseCommitSha &&
        other.evidenceId === row.evidenceId &&
        prActive.has(other.status)
      ) {
        return {
          claimed: false,
          suggestion: null,
          reason: other.prNumber != null ? "pr_already_exists" : "already_in_progress",
        };
      }
    }
    row.status = "pr_opening";
    row.headBranch = row.headBranch || input.headBranch;
    row.prLeaseExpiresAt = leaseExpiresAt;
    row.errorCode = null;
    row.errorMessage = null;
    row.updatedAt = now;
    return { claimed: true, suggestion: { ...row } };
  }

  async updateFixSuggestionPrResult(input: {
    id: string;
    status: FixSuggestionStatus;
    headBranch?: string | null;
    prNumber?: number | null;
    prUrl?: string | null;
    headSha?: string | null;
    ciConclusion?: string | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    mergedAt?: Date | null;
    closedAt?: Date | null;
    lastEventAt?: Date | null;
    nowMs?: number;
  }) {
    const row = this.fixSuggestionsMap.get(input.id);
    if (!row) return null;
    row.status = input.status;
    if (input.status !== "pr_opening") {
      row.prLeaseExpiresAt = null;
    }
    if ("headBranch" in input) row.headBranch = input.headBranch ?? null;
    if ("prNumber" in input) row.prNumber = input.prNumber ?? null;
    if ("prUrl" in input) row.prUrl = input.prUrl ?? null;
    if ("headSha" in input) row.headSha = input.headSha ?? null;
    if ("ciConclusion" in input) row.ciConclusion = input.ciConclusion ?? null;
    if ("errorCode" in input) row.errorCode = input.errorCode ?? null;
    if ("errorMessage" in input) {
      row.errorMessage = input.errorMessage ? input.errorMessage.slice(0, 400) : null;
    }
    if ("mergedAt" in input) row.mergedAt = input.mergedAt ?? null;
    if ("closedAt" in input) row.closedAt = input.closedAt ?? null;
    if ("lastEventAt" in input) row.lastEventAt = input.lastEventAt ?? null;
    row.updatedAt = new Date(input.nowMs ?? Date.now());
    return { ...row };
  }

  async markFixSuggestionSuperseded(
    id: string,
    errorCode: string,
    errorMessage: string,
    nowMs = Date.now()
  ) {
    const row = this.fixSuggestionsMap.get(id);
    if (!row) return;
    row.status = "superseded";
    row.prLeaseExpiresAt = null;
    row.errorCode = errorCode;
    row.errorMessage = errorMessage.slice(0, 400);
    row.updatedAt = new Date(nowMs);
  }

  async updateFixOutcomeFromWebhook(input: {
    repositoryId: string;
    prNumber?: number | null;
    headBranch?: string | null;
    headSha?: string | null;
    outcome: "merged" | "closed_unmerged" | "ci_passed" | "ci_failed" | "ci_pending";
    ciConclusion?: string | null;
    isCompleteReevaluation?: boolean;
    eventAtMs: number;
  }) {
    const eventDate = new Date(input.eventAtMs);
    const incomingSha =
      typeof input.headSha === "string" && input.headSha.trim()
        ? input.headSha.trim().toLowerCase()
        : null;
    let updatedCount = 0;
    for (const row of this.fixSuggestionsMap.values()) {
      if (row.repositoryId !== input.repositoryId) continue;
      const matched =
        typeof input.prNumber === "number"
          ? row.prNumber === input.prNumber
          : input.headSha
            ? row.headSha === input.headSha
            : input.headBranch
              ? row.headBranch === input.headBranch
              : false;
      if (!matched) continue;
      if (row.lastEventAt && eventDate.getTime() < row.lastEventAt.getTime()) continue;
      if (row.status === "merged" && input.outcome !== "merged") continue;
      if (
        row.status === "closed_unmerged" &&
        (input.outcome === "ci_passed" ||
          input.outcome === "ci_failed" ||
          input.outcome === "ci_pending")
      ) {
        continue;
      }

      const rowSha =
        typeof row.headSha === "string" && row.headSha.trim()
          ? row.headSha.trim().toLowerCase()
          : null;
      const isNewHeadSha = Boolean(incomingSha && rowSha && incomingSha !== rowSha);

      if (
        input.outcome === "ci_passed" &&
        !isNewHeadSha &&
        !input.isCompleteReevaluation &&
        row.status === "ci_failed"
      ) {
        continue;
      }
      if (input.outcome === "ci_pending" && !isNewHeadSha && row.status !== "pr_opened") {
        continue;
      }

      row.lastEventAt = eventDate;
      row.updatedAt = eventDate;
      if (incomingSha) {
        row.headSha = incomingSha;
      }
      if (input.outcome === "merged") {
        row.status = "merged";
        row.mergedAt = row.mergedAt ?? eventDate;
        row.closedAt = row.closedAt ?? eventDate;
      } else if (input.outcome === "closed_unmerged") {
        row.status = "closed_unmerged";
        row.closedAt = row.closedAt ?? eventDate;
      } else if (input.outcome === "ci_pending") {
        row.status = "ci_pending";
        row.ciConclusion = null;
      } else {
        row.status = input.outcome;
        row.ciConclusion =
          input.ciConclusion ?? (input.outcome === "ci_passed" ? "success" : "failure");
      }
      updatedCount += 1;
    }
    return updatedCount;
  }
}

void asc;
