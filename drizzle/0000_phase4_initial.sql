CREATE TABLE "analysis_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository_id" uuid NOT NULL,
	"commit_sha" text NOT NULL,
	"scoring_version" text NOT NULL,
	"analyzer_version" text NOT NULL,
	"status" text NOT NULL,
	"attempt_count" integer DEFAULT 1 NOT NULL,
	"health_score" real,
	"risk_score" real,
	"metrics_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"partial_reasons" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error_code" text,
	"error_message" text,
	"started_at" timestamp with time zone,
	"heartbeat_at" timestamp with time zone,
	"lease_expires_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_analysis_runs_status" CHECK ("analysis_runs"."status" IN ('queued','running','completed','partial','superseded','failed'))
);
--> statement-breakpoint
CREATE TABLE "chat_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"role" text NOT NULL,
	"content" text NOT NULL,
	"citations_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_chat_messages_role" CHECK ("chat_messages"."role" IN ('user','assistant'))
);
--> statement-breakpoint
CREATE TABLE "chat_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"analysis_run_id" uuid NOT NULL,
	"anon_token_hash" text NOT NULL,
	"model" text,
	"prompt_version" text,
	"turn_count" integer DEFAULT 0 NOT NULL,
	"tokens_used" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "findings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"analysis_run_id" uuid NOT NULL,
	"evidence_id" text NOT NULL,
	"source" text NOT NULL,
	"evidence_level" text NOT NULL,
	"severity" text NOT NULL,
	"title" text NOT NULL,
	"file_path" text,
	"start_line" integer,
	"end_line" integer,
	"metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ai_triage_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_findings_evidence_level" CHECK ("findings"."evidence_level" IN ('VERIFIED','STATIC','HEURISTIC','AI_HYPOTHESIS')),
	CONSTRAINT "chk_findings_severity" CHECK ("findings"."severity" IN ('CRITICAL','HIGH','MEDIUM','LOW','INFO'))
);
--> statement-breakpoint
CREATE TABLE "index_symbols" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"analysis_run_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"file_path" text NOT NULL,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"complexity" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "chk_index_symbols_kind" CHECK ("index_symbols"."kind" IN ('function','class','method'))
);
--> statement-breakpoint
CREATE TABLE "llm_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invocation_id" text,
	"analysis_run_id" uuid,
	"chat_session_id" uuid,
	"feature" text NOT NULL,
	"model" text NOT NULL,
	"prompt_version" text NOT NULL,
	"input_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"cost_microdollars" bigint NOT NULL,
	"latency_ms" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_llm_usage_feature" CHECK ("llm_usage"."feature" IN ('explain_plan','ask_chat','triage'))
);
--> statement-breakpoint
CREATE TABLE "repositories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"github_repo_id" bigint,
	"owner" text NOT NULL,
	"name" text NOT NULL,
	"is_private" boolean DEFAULT false NOT NULL,
	"default_branch" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repositories_github_repo_id_unique" UNIQUE("github_repo_id")
);
--> statement-breakpoint
ALTER TABLE "analysis_runs" ADD CONSTRAINT "analysis_runs_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_session_id_chat_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."chat_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD CONSTRAINT "chat_sessions_analysis_run_id_analysis_runs_id_fk" FOREIGN KEY ("analysis_run_id") REFERENCES "public"."analysis_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_analysis_run_id_analysis_runs_id_fk" FOREIGN KEY ("analysis_run_id") REFERENCES "public"."analysis_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "index_symbols" ADD CONSTRAINT "index_symbols_analysis_run_id_analysis_runs_id_fk" FOREIGN KEY ("analysis_run_id") REFERENCES "public"."analysis_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_usage" ADD CONSTRAINT "llm_usage_analysis_run_id_analysis_runs_id_fk" FOREIGN KEY ("analysis_run_id") REFERENCES "public"."analysis_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_usage" ADD CONSTRAINT "llm_usage_chat_session_id_chat_sessions_id_fk" FOREIGN KEY ("chat_session_id") REFERENCES "public"."chat_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_runs_active_cache_key" ON "analysis_runs" USING btree ("repository_id","commit_sha","scoring_version","analyzer_version") WHERE "analysis_runs"."status" IN ('queued','running','completed','partial');--> statement-breakpoint
CREATE INDEX "idx_runs_repo_history" ON "analysis_runs" USING btree ("repository_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_chat_messages_session_time" ON "chat_messages" USING btree ("session_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_findings_run_evidence" ON "findings" USING btree ("analysis_run_id","evidence_id");--> statement-breakpoint
CREATE INDEX "idx_findings_run_severity" ON "findings" USING btree ("analysis_run_id","severity");--> statement-breakpoint
CREATE INDEX "idx_index_symbols_run_name" ON "index_symbols" USING btree ("analysis_run_id","name");--> statement-breakpoint
CREATE INDEX "idx_index_symbols_run_path" ON "index_symbols" USING btree ("analysis_run_id","file_path");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_llm_usage_invocation_id" ON "llm_usage" USING btree ("invocation_id") WHERE "llm_usage"."invocation_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_llm_usage_created_at" ON "llm_usage" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_repositories_owner_name" ON "repositories" USING btree ("owner","name");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_repositories_unresolved_slug" ON "repositories" USING btree ("owner","name") WHERE "repositories"."github_repo_id" IS NULL;