-- Rollback for 0199.
ALTER TABLE "sessions" DROP COLUMN IF EXISTS "youtube_logs_pruned_at";
