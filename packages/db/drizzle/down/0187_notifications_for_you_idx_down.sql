-- Rollback for 0187_notifications_for_you_idx.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- For You keeps working without it, just slower (it falls back to notifications_target_actor_idx).
DROP INDEX CONCURRENTLY IF EXISTS "notifications_for_you_idx";
