-- Rollback for 0204_relationships_drop_full_unique.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Fails if a closed link and another row share (source_id, target_id, type): resolve those rows
-- by hand first (delete the closed copy), then run this. Builds a unique index under a table lock,
-- so run it off-peak.
ALTER TABLE "relationships"
  ADD CONSTRAINT "relationships_src_tgt_type_uniq" UNIQUE ("source_id", "target_id", "type");
