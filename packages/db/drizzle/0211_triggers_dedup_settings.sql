-- Settings that decide how a repeat start on the same work is treated, as real columns on triggers.
-- A template push replaces triggers.metadata as a whole, so these cannot live there.
--
-- All five are additive. dedup_scope, stale_after_ms, backfill_policy and concurrency are nullable
-- with no default (NULL = "use the platform default"). wait_for_blockers is NOT NULL DEFAULT false,
-- a constant default, so Postgres adds it without rewriting the table. triggers is not on the
-- hot-tables list in packages/db/MIGRATIONS.md.
-- dedup_scope: NULL or 'assignee' (one claim per agent and object) or 'trigger' (one claim per trigger).
ALTER TABLE "triggers" ADD COLUMN IF NOT EXISTS "dedup_scope" text;
ALTER TABLE "triggers" ADD COLUMN IF NOT EXISTS "stale_after_ms" integer;
ALTER TABLE "triggers" ADD COLUMN IF NOT EXISTS "wait_for_blockers" boolean NOT NULL DEFAULT false;
ALTER TABLE "triggers" ADD COLUMN IF NOT EXISTS "backfill_policy" text;
ALTER TABLE "triggers" ADD COLUMN IF NOT EXISTS "concurrency" integer;
