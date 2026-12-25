-- Rollback for 0210_relationships_workspace_idx.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
DROP INDEX CONCURRENTLY IF EXISTS "relationships_workspace_idx";
