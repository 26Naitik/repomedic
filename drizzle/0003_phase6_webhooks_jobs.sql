CREATE TABLE "analysis_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"delivery_id" text,
	"repository_id" uuid NOT NULL,
	"installation_id" bigint,
	"job_type" text DEFAULT 'pr_review' NOT NULL,
	"commit_sha" text NOT NULL,
	"base_sha" text,
	"pr_number" integer,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"checkpoint_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error_code" text,
	"error_message" text,
	"heartbeat_at" timestamp with time zone,
	"lease_expires_at" timestamp with time zone,
	"next_retry_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_analysis_jobs_job_type" CHECK ("analysis_jobs"."job_type" IN ('pr_review','repo_rescan')),
	CONSTRAINT "chk_analysis_jobs_status" CHECK ("analysis_jobs"."status" IN ('queued','running','completed','failed','superseded'))
);
--> statement-breakpoint
CREATE TABLE "webhook_deliveries" (
	"delivery_id" text PRIMARY KEY NOT NULL,
	"installation_id" bigint,
	"event_type" text NOT NULL,
	"status" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_webhook_deliveries_status" CHECK ("webhook_deliveries"."status" IN ('accepted','processed','ignored','failed'))
);
--> statement-breakpoint
ALTER TABLE "analysis_jobs" ADD CONSTRAINT "analysis_jobs_delivery_id_webhook_deliveries_delivery_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."webhook_deliveries"("delivery_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analysis_jobs" ADD CONSTRAINT "analysis_jobs_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_analysis_jobs_status_created" ON "analysis_jobs" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "idx_analysis_jobs_repo_pr" ON "analysis_jobs" USING btree ("repository_id","pr_number","commit_sha");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_analysis_jobs_active_pr_sha" ON "analysis_jobs" USING btree ("repository_id","pr_number","commit_sha") WHERE "analysis_jobs"."status" IN ('queued','running');