-- A change an agent asked for on a locked item, kept until a person approves or rejects it (bet
-- "Lock items against agent changes", task "Approve one exact change").
--
-- One new table and its two indexes, nothing else, no backfill. The table is new and empty, so no
-- lock concern, and it is not on the hot-tables list in packages/db/MIGRATIONS.md. The partial
-- unique index allows one pending change per item, so a newer proposal replaces the older one
-- (which goes void in the same write). entity_id is text because the four kinds of item (agent,
-- trigger, object, skill) are not all keyed the same way, and there is deliberately no foreign key
-- to them: deleting an item must not be blocked by, or lose, what was asked of it. Row-level
-- security is on because 0111_enable_rls_public_tables ran before this table existed.
-- Down: drizzle/down/0202_pending_item_changes_down.sql.
CREATE TABLE IF NOT EXISTS "pending_item_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"operation" text NOT NULL,
	"payload" jsonb NOT NULL,
	"proposed_by" uuid REFERENCES "actors"("id") ON DELETE SET NULL,
	"proposed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"content_hash" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"resolved_by" uuid REFERENCES "actors"("id") ON DELETE SET NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "pending_item_changes_entity_type_enum" CHECK ("entity_type" IN ('agent', 'trigger', 'object', 'skill')),
	CONSTRAINT "pending_item_changes_status_enum" CHECK ("status" IN ('pending', 'approved', 'rejected', 'void'))
);
--> statement-breakpoint
ALTER TABLE "pending_item_changes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pending_item_changes_one_pending_uniq" ON "pending_item_changes" USING btree ("entity_type", "entity_id") WHERE "status" = 'pending';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pending_item_changes_workspace_status_idx" ON "pending_item_changes" USING btree ("workspace_id", "status", "entity_type");
