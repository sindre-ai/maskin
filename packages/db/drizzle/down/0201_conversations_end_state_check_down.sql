-- Rollback for 0201.
ALTER TABLE "conversations" DROP COLUMN IF EXISTS "end_state_check";
