-- Rollback for 0200.
DROP INDEX CONCURRENTLY IF EXISTS "sessions_youtube_logs_unpruned_idx";
