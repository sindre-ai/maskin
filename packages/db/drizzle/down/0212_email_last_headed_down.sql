-- Rollback for 0212.
ALTER TABLE "notification_preferences" DROP COLUMN IF EXISTS "email_last_headed";
