-- Rollback for 0194: bring the partial index back.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "sessions_session_state_state_entered_at_idx"
	ON "sessions" USING btree ("session_state", "state_entered_at")
	WHERE "session_state" IN ('starting', 'running', 'waiting_for_machine');
