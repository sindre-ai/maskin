-- Rollback for 0191. The spawn-anchor update falls back to a scan of sessions.
DROP INDEX CONCURRENTLY IF EXISTS "sessions_source_session_id_idx";
