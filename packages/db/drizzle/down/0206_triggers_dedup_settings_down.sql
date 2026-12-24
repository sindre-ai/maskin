-- Rollback for 0206.
ALTER TABLE "triggers" DROP COLUMN IF EXISTS "concurrency";
ALTER TABLE "triggers" DROP COLUMN IF EXISTS "backfill_policy";
ALTER TABLE "triggers" DROP COLUMN IF EXISTS "wait_for_blockers";
ALTER TABLE "triggers" DROP COLUMN IF EXISTS "stale_after_ms";
ALTER TABLE "triggers" DROP COLUMN IF EXISTS "dedup_scope";
