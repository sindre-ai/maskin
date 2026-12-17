-- The session reaper filters on session_state and state_entered_at and reads status
-- and driver_heartbeat_at. The old partial index covered only starting, running and
-- waiting_for_machine, so the queued-rescue scan could not use it and read the table.
-- Cover every state and include the two filtered columns. Replaces
-- sessions_session_state_state_entered_at_idx, dropped in migration 0194.
--
-- Alone in its file: CREATE INDEX CONCURRENTLY (packages/db/MIGRATIONS.md Rule 1).
-- Down: drizzle/down/0192_sessions_state_entered_cover_idx_down.sql.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "sessions_state_entered_cover_idx"
	ON "sessions" USING btree ("session_state", "state_entered_at")
	INCLUDE ("status", "driver_heartbeat_at");
