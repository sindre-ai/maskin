-- Migration 0192 supersedes this index: same key columns plus INCLUDE and no state
-- predicate, so the queued-rescue query can use it too. Keeping both doubled the index
-- write cost on every session update.
--
-- Alone in its file: DROP INDEX CONCURRENTLY.
-- Down: drizzle/down/0194_drop_session_state_partial_idx_down.sql.
DROP INDEX CONCURRENTLY IF EXISTS "sessions_session_state_state_entered_at_idx";
