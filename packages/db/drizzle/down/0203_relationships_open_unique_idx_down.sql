-- Rollback for 0203_relationships_open_unique_idx.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Run 0204's rollback first (the old full constraint must be back before this index goes).
DROP INDEX CONCURRENTLY IF EXISTS "relationships_open_src_tgt_type_uniq";
