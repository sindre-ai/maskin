-- Rollback for 0180_chat_redesign_server_fields.sql. Roll back the code that reads these columns first.
--
-- Drops every pin, every person's mute and the deleted marks. A chat that was soft-deleted comes back
-- to everyone when the column goes, so restore or purge them first if that matters. The unique
-- indexes go back to ignoring nothing: if a deleted chat and a live one now share a DM pair or a
-- subject, the CREATE UNIQUE INDEX below fails until one of them is removed.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

DROP INDEX IF EXISTS "conversations_deleted_at_idx";

DROP INDEX IF EXISTS "conversations_direct_pair_uniq";
CREATE UNIQUE INDEX IF NOT EXISTS "conversations_direct_pair_uniq"
	ON "conversations" USING btree ("workspace_id", "direct_pair_key")
	WHERE "direct_pair_key" IS NOT NULL;

DROP INDEX IF EXISTS "conversations_subject_uniq";
CREATE UNIQUE INDEX IF NOT EXISTS "conversations_subject_uniq"
	ON "conversations" USING btree ("workspace_id", "subject_type", "subject_id")
	WHERE "subject_id" IS NOT NULL;

ALTER TABLE "conversations" DROP CONSTRAINT IF EXISTS "conversations_deleted_by_actors_id_fk";
ALTER TABLE "conversations" DROP CONSTRAINT IF EXISTS "conversations_pinned_message_id_messages_id_fk";
ALTER TABLE "conversations" DROP COLUMN IF EXISTS "deleted_by";
ALTER TABLE "conversations" DROP COLUMN IF EXISTS "deleted_at";
ALTER TABLE "conversations" DROP COLUMN IF EXISTS "pinned_message_id";
ALTER TABLE "conversation_participants" DROP COLUMN IF EXISTS "muted_at";
