-- "Last session per actor" queries filter workspace_id and actor_id and take
-- max(created_at) over the result. There was no index in that order, so each call read
-- a slice of the table. Small table, cheap index.
--
-- Alone in its file: CREATE INDEX CONCURRENTLY (packages/db/MIGRATIONS.md Rule 1).
-- Down: drizzle/down/0193_sessions_ws_actor_created_idx_down.sql.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "sessions_ws_actor_created_idx"
	ON "sessions" USING btree ("workspace_id", "actor_id", "created_at");
