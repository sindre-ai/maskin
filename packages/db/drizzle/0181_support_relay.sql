-- Support chats between a customer workspace and ours (bet "Message us from inside Maskin", task 1).
-- support_relay_pairs: one row per customer workspace, naming the two chats that are kept in step
-- (the customer's copy and ours) and the one hidden relay actor of each workspace. Chats carry no
-- free metadata, so the pair is stored here and found by this row only, never by an id a caller
-- passes in. Deleting either workspace or either chat removes the row.
-- actors: a relay actor is an ordinary human-type actor with metadata.support_relay.workspace_id
-- set. The partial unique index below makes "one relay actor per workspace" a database rule, so a
-- retry or a second session cannot make another. A relay actor has no email, no key and no
-- membership row, so no member list or count can reach it.
-- messages: a copied message carries metadata.relay.from_message_id. The unique index makes a
-- message copy into one chat once, however often the copy runs.
-- New table plus two partial indexes. messages and actors are large but not on the hot-tables
-- list (MIGRATIONS.md); the two indexes are partial on a key no existing row has, so they build
-- over an empty set of matches. Row-level security is on, as 0111 requires for new tables.
-- Down: drizzle/down/0181_support_relay_down.sql.

CREATE TABLE IF NOT EXISTS "support_relay_pairs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"customer_workspace_id" uuid NOT NULL UNIQUE REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"internal_workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"customer_conversation_id" uuid NOT NULL UNIQUE REFERENCES "conversations"("id") ON DELETE CASCADE,
	"internal_conversation_id" uuid NOT NULL UNIQUE REFERENCES "conversations"("id") ON DELETE CASCADE,
	"customer_relay_actor_id" uuid NOT NULL REFERENCES "actors"("id"),
	"internal_relay_actor_id" uuid NOT NULL REFERENCES "actors"("id"),
	"created_at" timestamp with time zone NOT NULL DEFAULT now(),
	CONSTRAINT "support_relay_pairs_distinct_workspaces" CHECK ("customer_workspace_id" <> "internal_workspace_id")
);
--> statement-breakpoint
ALTER TABLE "support_relay_pairs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "support_relay_pairs_internal_ws_idx" ON "support_relay_pairs" ("internal_workspace_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "actors_support_relay_workspace_uniq"
	ON "actors" ((("metadata" -> 'support_relay') ->> 'workspace_id'))
	WHERE ("metadata" -> 'support_relay') IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "messages_relay_copy_uniq"
	ON "messages" ("conversation_id", ((("metadata" -> 'relay') ->> 'from_message_id')))
	WHERE ("metadata" -> 'relay') IS NOT NULL;
