-- Step 3 of 3 for link end dates. The full unique constraint on (source_id, target_id, type)
-- would block adding a link again after its old copy is closed, so it goes. The open-link unique
-- index from 0203 keeps one open link per (source, target, type). Dropping a constraint is a
-- brief catalog change, no table rewrite.
--
-- Code deployed with this migration names the partial index in its ON CONFLICT clauses
-- (apps/dev/src/lib/relationship-links.ts). Down: drizzle/down/0204_relationships_drop_full_unique_down.sql.
ALTER TABLE "relationships" DROP CONSTRAINT IF EXISTS "relationships_src_tgt_type_uniq";
