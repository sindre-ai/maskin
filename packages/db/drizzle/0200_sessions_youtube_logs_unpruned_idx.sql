-- The YouTube sweep's work list: interactive sessions whose logs it has not checked yet,
-- oldest first. Interactive sessions are the only ones that can still hold logs past the
-- retention cutoff (the general prune deletes and marks the non-interactive ones), so the
-- index carries only that slice. A session leaves the index when the sweep marks it, which
-- keeps steady state to the sessions that crossed the cutoff since the last run.
--
-- Alone in its file: CREATE INDEX CONCURRENTLY (packages/db/MIGRATIONS.md Rule 1).
-- Down: drizzle/down/0200_sessions_youtube_logs_unpruned_idx_down.sql.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "sessions_youtube_logs_unpruned_idx"
	ON "sessions" USING btree ("completed_at")
	WHERE "interactive" = true AND "completed_at" IS NOT NULL AND "youtube_logs_pruned_at" IS NULL;
