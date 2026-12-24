-- Step 2 of 3 for link end dates. The same link (source, target, type) may exist once OPEN and
-- any number of times CLOSED, so uniqueness moves to a partial unique index over open links.
-- Built next to the old constraint (still in place until 0204), so there is no window without a
-- uniqueness guarantee. Existing rows are all open and already unique on the same three columns,
-- so the build cannot hit a duplicate.
--
-- Alone in its file: CREATE INDEX CONCURRENTLY cannot share a transaction with other statements
-- (see packages/db/MIGRATIONS.md Rule 1). If an interrupted build leaves an INVALID index, drop it
-- first. Down: drizzle/down/0203_relationships_open_unique_idx_down.sql.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "relationships_open_src_tgt_type_uniq"
  ON "relationships" USING btree ("source_id", "target_id", "type")
  WHERE "ended_at" IS NULL;
