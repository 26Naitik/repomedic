CREATE TABLE "github_installations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"installation_id" bigint NOT NULL,
	"account_id" bigint NOT NULL,
	"account_type" text NOT NULL,
	"account_login" text NOT NULL,
	"permissions_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"suspended_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_installations_installation_id_unique" UNIQUE("installation_id")
);
--> statement-breakpoint
CREATE TABLE "installation_repositories" (
	"installation_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "repo_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"installation_id" uuid,
	"deterministic_only" boolean DEFAULT false NOT NULL,
	"allow_osv_lookup" boolean DEFAULT true NOT NULL,
	"cadence" text DEFAULT 'daily' NOT NULL,
	"last_scanned_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_repo_subscriptions_cadence" CHECK ("repo_subscriptions"."cadence" IN ('daily','manual'))
);
--> statement-breakpoint
CREATE TABLE "user_installations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"installation_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"github_user_id" bigint NOT NULL,
	"login" text NOT NULL,
	"ai_code_consent" boolean DEFAULT false NOT NULL,
	"osv_lookup_consent" boolean DEFAULT true NOT NULL,
	"deterministic_only" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_github_user_id_unique" UNIQUE("github_user_id")
);
--> statement-breakpoint
DROP INDEX "idx_runs_active_cache_key";--> statement-breakpoint
ALTER TABLE "analysis_runs" ADD COLUMN "is_private" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "analysis_runs" ADD COLUMN "triggered_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "analysis_runs" ADD COLUMN "security_score" real;--> statement-breakpoint
ALTER TABLE "analysis_runs" ADD COLUMN "osv_summary_json" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "user_id" uuid;--> statement-breakpoint
ALTER TABLE "llm_usage" ADD COLUMN "user_id" uuid;--> statement-breakpoint
ALTER TABLE "installation_repositories" ADD CONSTRAINT "installation_repositories_installation_id_github_installations_id_fk" FOREIGN KEY ("installation_id") REFERENCES "public"."github_installations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "installation_repositories" ADD CONSTRAINT "installation_repositories_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repo_subscriptions" ADD CONSTRAINT "repo_subscriptions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repo_subscriptions" ADD CONSTRAINT "repo_subscriptions_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repo_subscriptions" ADD CONSTRAINT "repo_subscriptions_installation_id_github_installations_id_fk" FOREIGN KEY ("installation_id") REFERENCES "public"."github_installations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_installations" ADD CONSTRAINT "user_installations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_installations" ADD CONSTRAINT "user_installations_installation_id_github_installations_id_fk" FOREIGN KEY ("installation_id") REFERENCES "public"."github_installations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_installation_repos_repo_id" ON "installation_repositories" USING btree ("repository_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pk_installation_repositories" ON "installation_repositories" USING btree ("installation_id","repository_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_repo_subscriptions_user_repo" ON "repo_subscriptions" USING btree ("user_id","repository_id");--> statement-breakpoint
CREATE INDEX "idx_repo_subscriptions_cadence_scanned" ON "repo_subscriptions" USING btree ("cadence","last_scanned_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_user_installations_user_inst" ON "user_installations" USING btree ("user_id","installation_id");--> statement-breakpoint
CREATE INDEX "idx_user_installations_inst_id" ON "user_installations" USING btree ("installation_id");--> statement-breakpoint
CREATE INDEX "idx_user_sessions_user_id" ON "user_sessions" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "analysis_runs" ADD CONSTRAINT "analysis_runs_triggered_by_user_id_users_id_fk" FOREIGN KEY ("triggered_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD CONSTRAINT "chat_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_usage" ADD CONSTRAINT "llm_usage_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_runs_active_public_cache_key" ON "analysis_runs" USING btree ("repository_id","commit_sha","scoring_version","analyzer_version") WHERE "analysis_runs"."is_private" = false AND "analysis_runs"."status" IN ('queued','running','completed','partial');--> statement-breakpoint
CREATE UNIQUE INDEX "idx_runs_active_private_cache_key" ON "analysis_runs" USING btree ("repository_id","commit_sha","scoring_version","analyzer_version","triggered_by_user_id") WHERE "analysis_runs"."is_private" = true AND "analysis_runs"."status" IN ('queued','running','completed','partial');