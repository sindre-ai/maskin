-- Rollback for 0211_backfill_relationships_workspace.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Nothing to undo: the backfill only fills a column that 0209's rollback drops. Kept so every
-- forward file has a matching rollback file.
SELECT 1;
