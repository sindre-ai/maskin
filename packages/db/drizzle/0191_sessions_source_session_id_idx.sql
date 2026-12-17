-- sessions.source_session_id had no index. The spawn-anchor update filters on
-- (source_session_id = $1 OR spawned_by_session_id = $2), and without an index on the
-- first column the planner fell back to scanning sessions for every message.
--
-- Partial on IS NOT NULL: only spawned sessions carry a source session, so the index
-- holds a small slice. Same shape as sessions_spawned_by_session_id_idx (migration 0090).
--
-- Alone in its file: CREATE INDEX CONCURRENTLY (packages/db/MIGRATIONS.md Rule 1).
-- Down: drizzle/down/0191_sessions_source_session_id_idx_down.sql.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "sessions_source_session_id_idx"
	ON "sessions" USING btree ("source_session_id")
	WHERE "source_session_id" IS NOT NULL;
