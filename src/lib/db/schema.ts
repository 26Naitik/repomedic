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
    healthScore: real("health_score"),
    riskScore: real("risk_score"),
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
    uniqueIndex("idx_runs_active_cache_key")
      .on(t.repositoryId, t.commitSha, t.scoringVersion, t.analyzerVersion)
      .where(sql`${t.status} IN ('queued','running','completed','partial')`),
    index("idx_runs_repo_history").on(t.repositoryId, t.createdAt),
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

export const chatSessions = pgTable("chat_sessions", {
  id: uuid("id").defaultRandom().primaryKey(),
  analysisRunId: uuid("analysis_run_id")
    .notNull()
    .references(() => analysisRuns.id, { onDelete: "cascade" }),
  anonTokenHash: text("anon_token_hash").notNull(),
  model: text("model"),
  promptVersion: text("prompt_version"),
  turnCount: integer("turn_count").notNull().default(0),
  tokensUsed: integer("tokens_used").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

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
