-- Rollback for 0192. Recreate the old partial index first (0194's down does the same)
-- so the reaper keeps an index for the three hot states.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "sessions_session_state_state_entered_at_idx"
	ON "sessions" USING btree ("session_state", "state_entered_at")
	WHERE "session_state" IN ('starting', 'running', 'waiting_for_machine');
