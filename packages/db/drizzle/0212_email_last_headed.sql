-- What headed the last summary email, so the next one can fold a question that has not changed into
-- one "same as yesterday" line. A map of question key to a short fingerprint, written when the mail
-- is claimed. Additive and nullable with no default, so Postgres adds it without rewriting the
-- table. notification_preferences is not on the hot-tables list in packages/db/MIGRATIONS.md.
ALTER TABLE "notification_preferences" ADD COLUMN IF NOT EXISTS "email_last_headed" jsonb;
