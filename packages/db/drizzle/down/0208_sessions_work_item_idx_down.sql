-- Rollback for 0208.
DROP INDEX CONCURRENTLY IF EXISTS "sessions_work_item_id_idx";
