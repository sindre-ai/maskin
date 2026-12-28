-- A link that a newer fact replaces is closed, not deleted: it gets an end date and drops out of
-- default reads (lists, graph walks, search results), and the history can still be shown.
--
-- Nullable, no default: metadata-only on Postgres, no table rewrite, no long lock. Every existing
-- row reads NULL = open, so existing links behave as before. relationships is not on the
-- hot-tables list in packages/db/MIGRATIONS.md. Step 1 of 3 (0203 adds the open-link unique index,
-- 0204 drops the old unique constraint). Down: drizzle/down/0202_relationships_ended_at_down.sql.
ALTER TABLE "relationships" ADD COLUMN IF NOT EXISTS "ended_at" timestamp with time zone;
