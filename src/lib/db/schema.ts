import { sql } from "drizzle-orm";
import {
  pgTable,
  uuid,
  bigint,
  text,
  boolean,
  timestamp,
  integer,
  real,
  jsonb,
  index,
  uniqueIndex,
  check,
} from "drizzle-orm/pg-core";

export const repositories = pgTable(
  "repositories",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    githubRepoId: bigint("github_repo_id", { mode: "number" }).unique(),
    owner: text("owner").notNull(),
    name: text("name").notNull(),
    isPrivate: boolean("is_private").notNull().default(false),
    defaultBranch: text("default_branch"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_repositories_owner_name").on(t.owner, t.name),
    uniqueIndex("idx_repositories_unresolved_slug")
      .on(t.owner, t.name)
      .where(sql`${t.githubRepoId} IS NULL`),
  ]
);

export const analysisRuns = pgTable(
  "analysis_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    repositoryId: uuid("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    commitSha: text("commit_sha").notNull(),
    scoringVersion: text("scoring_version").notNull(),
    analyzerVersion: text("analyzer_version").notNull(),
    status: text("status").notNull(),
    attemptCount: integer("attempt_count").notNull().default(1),
    isPrivate: boolean("is_private").notNull().default(false),
    triggeredByUserId: uuid("triggered_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    healthScore: real("health_score"),
    riskScore: real("risk_score"),
    securityScore: real("security_score"),
    osvSummaryJson: jsonb("osv_summary_json").$type<Record<string, unknown>>().notNull().default({}),
    metricsJson: jsonb("metrics_json").$type<Record<string, unknown>>().notNull().default({}),
    partialReasons: jsonb("partial_reasons").$type<string[]>().notNull().default([]),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "chk_analysis_runs_status",
      sql`${t.status} IN ('queued','running','completed','partial','superseded','failed')`
    ),
    uniqueIndex("idx_runs_active_public_cache_key")
      .on(t.repositoryId, t.commitSha, t.scoringVersion, t.analyzerVersion)
      .where(
        sql`${t.isPrivate} = false AND ${t.status} IN ('queued','running','completed','partial')`
      ),
    uniqueIndex("idx_runs_active_private_cache_key")
      .on(t.repositoryId, t.commitSha, t.scoringVersion, t.analyzerVersion, t.triggeredByUserId)
      .where(
        sql`${t.isPrivate} = true AND ${t.status} IN ('queued','running','completed','partial')`
      ),
    index("idx_runs_repo_history").on(t.repositoryId, t.createdAt),
    index("idx_runs_created_at").on(t.createdAt),
  ]
);

export const indexSymbols = pgTable(
  "index_symbols",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    analysisRunId: uuid("analysis_run_id")
      .notNull()
      .references(() => analysisRuns.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    filePath: text("file_path").notNull(),
    startLine: integer("start_line").notNull(),
    endLine: integer("end_line").notNull(),
    complexity: integer("complexity").notNull().default(1),
  },
  (t) => [
    check("chk_index_symbols_kind", sql`${t.kind} IN ('function','class','method')`),
    index("idx_index_symbols_run_name").on(t.analysisRunId, t.name),
    index("idx_index_symbols_run_path").on(t.analysisRunId, t.filePath),
  ]
);

export const findings = pgTable(
  "findings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    analysisRunId: uuid("analysis_run_id")
      .notNull()
      .references(() => analysisRuns.id, { onDelete: "cascade" }),
    evidenceId: text("evidence_id").notNull(),
    source: text("source").notNull(),
    evidenceLevel: text("evidence_level").notNull(),
    severity: text("severity").notNull(),
    title: text("title").notNull(),
    filePath: text("file_path"),
    startLine: integer("start_line"),
    endLine: integer("end_line"),
    metadataJson: jsonb("metadata_json").$type<Record<string, unknown>>().notNull().default({}),
    aiTriageJson: jsonb("ai_triage_json").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "chk_findings_evidence_level",
      sql`${t.evidenceLevel} IN ('VERIFIED','STATIC','HEURISTIC','AI_HYPOTHESIS')`
    ),
    check(
      "chk_findings_severity",
      sql`${t.severity} IN ('CRITICAL','HIGH','MEDIUM','LOW','INFO')`
    ),
    uniqueIndex("uq_findings_run_evidence").on(t.analysisRunId, t.evidenceId),
    index("idx_findings_run_severity").on(t.analysisRunId, t.severity),
  ]
);

export const chatSessions = pgTable(
  "chat_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    analysisRunId: uuid("analysis_run_id")
      .notNull()
      .references(() => analysisRuns.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    anonTokenHash: text("anon_token_hash").notNull(),
    model: text("model"),
    promptVersion: text("prompt_version"),
    turnCount: integer("turn_count").notNull().default(0),
    tokensUsed: integer("tokens_used").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("idx_chat_sessions_updated_at").on(t.updatedAt)]
);

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => chatSessions.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    content: text("content").notNull(),
    citationsJson: jsonb("citations_json").$type<Array<Record<string, unknown>>>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("chk_chat_messages_role", sql`${t.role} IN ('user','assistant')`),
    index("idx_chat_messages_session_time").on(t.sessionId, t.createdAt),
  ]
);

export const llmUsage = pgTable(
  "llm_usage",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    invocationId: text("invocation_id"),
    analysisRunId: uuid("analysis_run_id").references(() => analysisRuns.id, {
      onDelete: "set null",
    }),
    chatSessionId: uuid("chat_session_id").references(() => chatSessions.id, {
      onDelete: "set null",
    }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    feature: text("feature").notNull(),
    model: text("model").notNull(),
    promptVersion: text("prompt_version").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    costMicrodollars: bigint("cost_microdollars", { mode: "number" }).notNull(),
    latencyMs: integer("latency_ms").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("chk_llm_usage_feature", sql`${t.feature} IN ('explain_plan','ask_chat','triage')`),
    uniqueIndex("idx_llm_usage_invocation_id")
      .on(t.invocationId)
      .where(sql`${t.invocationId} IS NOT NULL`),
    index("idx_llm_usage_created_at").on(t.createdAt),
  ]
);

export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  githubUserId: bigint("github_user_id", { mode: "number" }).notNull().unique(),
  login: text("login").notNull(),
  aiCodeConsent: boolean("ai_code_consent").notNull().default(false),
  osvLookupConsent: boolean("osv_lookup_consent").notNull().default(true),
  deterministicOnly: boolean("deterministic_only").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const userSessions = pgTable(
  "user_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    encryptedOauthToken: text("encrypted_oauth_token"),
    oauthTokenUpdatedAt: timestamp("oauth_token_updated_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("idx_user_sessions_user_id").on(t.userId)]
);

export const githubInstallations = pgTable("github_installations", {
  id: uuid("id").defaultRandom().primaryKey(),
  installationId: bigint("installation_id", { mode: "number" }).notNull().unique(),
  accountId: bigint("account_id", { mode: "number" }).notNull(),
  accountType: text("account_type").notNull(),
  accountLogin: text("account_login").notNull(),
  permissionsJson: jsonb("permissions_json").$type<Record<string, unknown>>().notNull().default({}),
  suspendedAt: timestamp("suspended_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const userInstallations = pgTable(
  "user_installations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    installationId: uuid("installation_id")
      .notNull()
      .references(() => githubInstallations.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("uq_user_installations_user_inst").on(t.userId, t.installationId),
    index("idx_user_installations_inst_id").on(t.installationId),
  ]
);

export const installationRepositories = pgTable(
  "installation_repositories",
  {
    installationId: uuid("installation_id")
      .notNull()
      .references(() => githubInstallations.id, { onDelete: "cascade" }),
    repositoryId: uuid("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_installation_repos_repo_id").on(t.repositoryId),
    uniqueIndex("pk_installation_repositories").on(t.installationId, t.repositoryId),
  ]
);

export const repoSubscriptions = pgTable(
  "repo_subscriptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    repositoryId: uuid("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    installationId: uuid("installation_id").references(() => githubInstallations.id, {
      onDelete: "set null",
    }),
    deterministicOnly: boolean("deterministic_only").notNull().default(false),
    allowOsvLookup: boolean("allow_osv_lookup").notNull().default(true),
    cadence: text("cadence").notNull().default("daily"),
    lastScannedAt: timestamp("last_scanned_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("chk_repo_subscriptions_cadence", sql`${t.cadence} IN ('daily','manual')`),
    uniqueIndex("uq_repo_subscriptions_user_repo").on(t.userId, t.repositoryId),
    index("idx_repo_subscriptions_cadence_scanned").on(t.cadence, t.lastScannedAt),
  ]
);

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    deliveryId: text("delivery_id").primaryKey(),
    installationId: bigint("installation_id", { mode: "number" }),
    eventType: text("event_type").notNull(),
    status: text("status").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "chk_webhook_deliveries_status",
      sql`${t.status} IN ('accepted','processed','ignored','failed')`
    ),
    index("idx_webhook_deliveries_status_received").on(t.status, t.receivedAt),
  ]
);

export const analysisJobs = pgTable(
  "analysis_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    deliveryId: text("delivery_id").references(() => webhookDeliveries.deliveryId, {
      onDelete: "set null",
    }),
    repositoryId: uuid("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    installationId: bigint("installation_id", { mode: "number" }),
    jobType: text("job_type").notNull().default("pr_review"),
    commitSha: text("commit_sha").notNull(),
    baseSha: text("base_sha"),
    prNumber: integer("pr_number"),
    status: text("status").notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    checkpointJson: jsonb("checkpoint_json").$type<Record<string, unknown>>().notNull().default({}),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "chk_analysis_jobs_job_type",
      sql`${t.jobType} IN ('pr_review','repo_rescan')`
    ),
    check(
      "chk_analysis_jobs_status",
      sql`${t.status} IN ('queued','running','completed','failed','superseded')`
    ),
    index("idx_analysis_jobs_status_created").on(t.status, t.createdAt),
    index("idx_analysis_jobs_repo_pr").on(t.repositoryId, t.prNumber, t.commitSha),
    uniqueIndex("uq_analysis_jobs_active_pr_sha")
      .on(t.repositoryId, t.prNumber, t.commitSha)
      .where(sql`${t.status} IN ('queued','running')`),
  ]
);

export const fixSuggestions = pgTable(
  "fix_suggestions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    repositoryId: uuid("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    installationId: bigint("installation_id", { mode: "number" }),
    analysisRunId: uuid("analysis_run_id").references(() => analysisRuns.id, {
      onDelete: "set null",
    }),
    findingKind: text("finding_kind").notNull(),
    evidenceId: text("evidence_id").notNull(),
    evidenceLevel: text("evidence_level").notNull(),
    targetBranch: text("target_branch").notNull(),
    baseCommitSha: text("base_commit_sha").notNull(),
    filePath: text("file_path").notNull(),
    title: text("title").notNull(),
    rationale: text("rationale").notNull(),
    diffPatch: text("diff_patch").notNull(),
    metadataJson: jsonb("metadata_json").$type<Record<string, unknown>>().notNull().default({}),
    status: text("status").notNull().default("suggested"),
    headBranch: text("head_branch"),
    prNumber: integer("pr_number"),
    prUrl: text("pr_url"),
    headSha: text("head_sha"),
    ciConclusion: text("ci_conclusion"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    prLeaseExpiresAt: timestamp("pr_lease_expires_at", { withTimezone: true }),
    mergedAt: timestamp("merged_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    lastEventAt: timestamp("last_event_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "chk_fix_suggestions_kind",
      sql`${t.findingKind} IN ('osv_upgrade','secret_env_extract')`
    ),
    check(
      "chk_fix_suggestions_evidence",
      sql`${t.evidenceLevel} IN ('VERIFIED','STATIC')`
    ),
    check(
      "chk_fix_suggestions_status",
      sql`${t.status} IN ('suggested','pr_opening','pr_opened','ci_pending','ci_passed','ci_failed','merged','closed_unmerged','superseded','failed')`
    ),
    uniqueIndex("uq_fix_suggestions_user_draft")
      .on(t.repositoryId, t.userId, t.baseCommitSha, t.evidenceId)
      .where(sql`${t.status} = 'suggested'`),
    uniqueIndex("uq_fix_suggestions_active_pr")
      .on(t.repositoryId, t.baseCommitSha, t.evidenceId)
      .where(
        sql`${t.status} IN ('pr_opening','pr_opened','ci_pending','ci_passed','ci_failed')`
      ),
    index("idx_fix_suggestions_repo_created").on(t.repositoryId, t.createdAt),
    index("idx_fix_suggestions_head_sha").on(t.headSha),
    index("idx_fix_suggestions_repo_pr").on(t.repositoryId, t.prNumber),
  ]
);
