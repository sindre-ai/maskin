-- Rollback for 0206.
ALTER TABLE "next_steps" DROP COLUMN IF EXISTS "waits_for";
