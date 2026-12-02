-- Server fields for the chat redesign (task "Store pins, mute, counts, answers and chat delete").
--
-- conversations.pinned_message_id: the one message pinned at the top of a chat, shared by everyone in
--   it. Nullable, ON DELETE SET NULL so a message that is removed takes its pin with it.
-- conversations.deleted_at / deleted_by: soft delete of a whole chat. A hard delete would cascade to
--   every message, so the row stays and an admin can restore it for 30 days.
-- conversation_participants.muted_at: when this person muted the chat, null when they have not. Same
--   pattern as later_at (0165): a person's own mark on their own participant row, never shared.
--
-- The one-DM-per-pair and one-chat-per-subject unique indexes now ignore a deleted chat, so deleting
-- a chat frees its pair or subject for a new one. They are rebuilt in place: the new index is built
-- under a temporary name, the old one dropped, then the new one renamed, so a unique index is in
-- force at every point. conversations is not on the hot-tables list (packages/db/MIGRATIONS.md) and
-- the table is small, so plain CREATE INDEX is fine.
--
-- Added columns are nullable with no default: no table rewrite, existing rows stay null.
-- Down: drizzle/down/0180_chat_redesign_server_fields_down.sql.

ALTER TABLE "conversations" ADD COLUMN IF NOT EXISTS "pinned_message_id" bigint;
ALTER TABLE "conversations" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp with time zone;
ALTER TABLE "conversations" ADD COLUMN IF NOT EXISTS "deleted_by" uuid;
ALTER TABLE "conversation_participants" ADD COLUMN IF NOT EXISTS "muted_at" timestamp with time zone;

DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'conversations_pinned_message_id_messages_id_fk') THEN
		ALTER TABLE "conversations"
			ADD CONSTRAINT "conversations_pinned_message_id_messages_id_fk"
			FOREIGN KEY ("pinned_message_id") REFERENCES "messages"("id") ON DELETE SET NULL;
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'conversations_deleted_by_actors_id_fk') THEN
		ALTER TABLE "conversations"
			ADD CONSTRAINT "conversations_deleted_by_actors_id_fk"
			FOREIGN KEY ("deleted_by") REFERENCES "actors"("id") ON DELETE SET NULL;
	END IF;
END $$;

-- One DM per pair, deleted chats aside.
CREATE UNIQUE INDEX IF NOT EXISTS "conversations_direct_pair_uniq_new"
	ON "conversations" USING btree ("workspace_id", "direct_pair_key")
	WHERE "direct_pair_key" IS NOT NULL AND "deleted_at" IS NULL;
DROP INDEX IF EXISTS "conversations_direct_pair_uniq";
ALTER INDEX "conversations_direct_pair_uniq_new" RENAME TO "conversations_direct_pair_uniq";

-- One chat per subject, deleted chats aside.
CREATE UNIQUE INDEX IF NOT EXISTS "conversations_subject_uniq_new"
	ON "conversations" USING btree ("workspace_id", "subject_type", "subject_id")
	WHERE "subject_id" IS NOT NULL AND "deleted_at" IS NULL;
DROP INDEX IF EXISTS "conversations_subject_uniq";
ALTER INDEX "conversations_subject_uniq_new" RENAME TO "conversations_subject_uniq";

-- Restore lists the chats deleted in the last 30 days; this keeps that read off the whole table.
CREATE INDEX IF NOT EXISTS "conversations_deleted_at_idx"
	ON "conversations" USING btree ("workspace_id", "deleted_at")
	WHERE "deleted_at" IS NOT NULL;
