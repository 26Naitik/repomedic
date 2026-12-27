CREATE INDEX "idx_runs_created_at" ON "analysis_runs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_chat_sessions_updated_at" ON "chat_sessions" USING btree ("updated_at");