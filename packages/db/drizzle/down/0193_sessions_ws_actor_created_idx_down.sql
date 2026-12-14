-- Rollback for 0193.
DROP INDEX CONCURRENTLY IF EXISTS "sessions_ws_actor_created_idx";
