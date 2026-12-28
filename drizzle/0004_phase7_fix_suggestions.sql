CREATE TABLE "fix_suggestions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"installation_id" bigint,
	"analysis_run_id" uuid,
	"finding_kind" text NOT NULL,
	"evidence_id" text NOT NULL,
	"evidence_level" text NOT NULL,
	"target_branch" text NOT NULL,
	"base_commit_sha" text NOT NULL,
	"file_path" text NOT NULL,
	"title" text NOT NULL,
	"rationale" text NOT NULL,
	"diff_patch" text NOT NULL,
	"metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'suggested' NOT NULL,
	"head_branch" text,
	"pr_number" integer,
	"pr_url" text,
	"head_sha" text,
	"ci_conclusion" text,
	"error_code" text,
	"error_message" text,
	"pr_lease_expires_at" timestamp with time zone,
	"merged_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"last_event_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_fix_suggestions_kind" CHECK ("fix_suggestions"."finding_kind" IN ('osv_upgrade','secret_env_extract')),
	CONSTRAINT "chk_fix_suggestions_evidence" CHECK ("fix_suggestions"."evidence_level" IN ('VERIFIED','STATIC')),
	CONSTRAINT "chk_fix_suggestions_status" CHECK ("fix_suggestions"."status" IN ('suggested','pr_opening','pr_opened','ci_pending','ci_passed','ci_failed','merged','closed_unmerged','superseded','failed'))
);
--> statement-breakpoint
ALTER TABLE "user_sessions" ADD COLUMN "encrypted_oauth_token" text;--> statement-breakpoint
ALTER TABLE "user_sessions" ADD COLUMN "oauth_token_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "fix_suggestions" ADD CONSTRAINT "fix_suggestions_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_suggestions" ADD CONSTRAINT "fix_suggestions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fix_suggestions" ADD CONSTRAINT "fix_suggestions_analysis_run_id_analysis_runs_id_fk" FOREIGN KEY ("analysis_run_id") REFERENCES "public"."analysis_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_fix_suggestions_user_draft" ON "fix_suggestions" USING btree ("repository_id","user_id","base_commit_sha","evidence_id") WHERE "fix_suggestions"."status" = 'suggested';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_fix_suggestions_active_pr" ON "fix_suggestions" USING btree ("repository_id","base_commit_sha","evidence_id") WHERE "fix_suggestions"."status" IN ('pr_opening','pr_opened','ci_pending','ci_passed','ci_failed');--> statement-breakpoint
CREATE INDEX "idx_fix_suggestions_repo_created" ON "fix_suggestions" USING btree ("repository_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_fix_suggestions_head_sha" ON "fix_suggestions" USING btree ("head_sha");--> statement-breakpoint
CREATE INDEX "idx_fix_suggestions_repo_pr" ON "fix_suggestions" USING btree ("repository_id","pr_number");