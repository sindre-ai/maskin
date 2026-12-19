-- One live hold per send, not per draft text (bet "Mandates, autonomy and trace for every actor",
-- task 5, "Wire holds and senders into send paths").
--
-- The old key was (workspace, object, content_hash), so the second live hold on the same draft text
-- was folded into the first: a Slack edit released as a second post to the thread instead of an
-- update, and a Send-from-own-address send released through the Gmail connection instead of Resend.
-- The key now names the send: the kind, the agent, the integration and identity that will send, and
-- the target the call named. Two retries of one send still match, so a retry cannot start a second
-- window, but two different sends on one text each get their own window.
--
-- Nullable parts are folded to one value (the zero uuid, the empty string) because Postgres treats
-- nulls as distinct in a unique index, which would let every retry insert a second row.
--
-- The table is small and not on the hot-table list (MIGRATIONS.md), so a plain drop and create is
-- fine. The old key is stricter than the new one, so no existing row can violate it.
--
-- Down: drizzle/down/0190_held_send_live_key_down.sql.
DROP INDEX IF EXISTS "held_sends_live_uniq";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "held_sends_live_uniq"
	ON "held_sends" USING btree (
		"workspace_id",
		"object_id",
		"content_hash",
		"kind",
		"agent_id",
		COALESCE("integration_id", '00000000-0000-0000-0000-000000000000'::uuid),
		COALESCE("identity_slug", ''),
		COALESCE("target", '')
	)
	WHERE "status" IN ('held', 'claimed');
