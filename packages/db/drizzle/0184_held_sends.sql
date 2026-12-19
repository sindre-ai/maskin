-- The undo window (bet "Mandates, autonomy and trace for every actor", task 4).
--
-- held_sends is one row per allowed send that waits for its release time. The server sweep
-- releases due rows with the database clock; a cancel claims the same status column, so only one
-- of release and cancel can win. The row also remembers which mandate row the action came from and
-- the drop a cancel made to it, once per action, so a Put back can restore the tier.
--
-- The table is new and empty, so no lock or backfill concern. check_eval_cases gets one more
-- source (a cancelled send) and the reason the person gave; the table is small and the new column
-- is nullable, so both changes are metadata only. Row-level security is on because
-- 0111_enable_rls_public_tables ran before this table existed.
-- Down: drizzle/down/0184_held_sends_down.sql.
CREATE TABLE IF NOT EXISTS "held_sends" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"agent_id" uuid NOT NULL REFERENCES "actors"("id") ON DELETE CASCADE,
	"kind" text NOT NULL,
	"object_id" uuid NOT NULL,
	"object_type" text NOT NULL,
	"content_hash" text NOT NULL,
	"author_actor_id" uuid REFERENCES "actors"("id") ON DELETE SET NULL,
	"session_id" uuid,
	"mandate_id" uuid,
	"tier" text NOT NULL,
	"audience" text,
	"initiator" text,
	"status" text DEFAULT 'held' NOT NULL,
	"window_seconds" integer NOT NULL,
	"release_at" timestamp with time zone NOT NULL,
	"claimed_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"ask_cause" text,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid REFERENCES "actors"("id") ON DELETE SET NULL,
	"cancel_reason" text,
	"dropped_at" timestamp with time zone,
	"dropped_cause" text,
	"dropped_from_tier" text,
	"dropped_to_tier" text,
	"dropped_prev_source" text,
	"dropped_prev_set_by" uuid,
	"put_back_at" timestamp with time zone,
	"put_back_by" uuid REFERENCES "actors"("id") ON DELETE SET NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "held_sends_status_enum" CHECK ("status" IN ('held', 'claimed', 'released', 'cancelled', 'asked', 'failed')),
	CONSTRAINT "held_sends_tier_enum" CHECK ("tier" IN ('check_then_do', 'do_and_tell')),
	CONSTRAINT "held_sends_cancel_reason_enum" CHECK ("cancel_reason" IS NULL OR "cancel_reason" IN ('wrong', 'changed_mind'))
);
--> statement-breakpoint
ALTER TABLE "held_sends" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "held_sends_due_idx" ON "held_sends" USING btree ("release_at") WHERE "status" = 'held';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "held_sends_claimed_idx" ON "held_sends" USING btree ("claimed_at") WHERE "status" = 'claimed';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "held_sends_workspace_object_idx" ON "held_sends" USING btree ("workspace_id", "object_id", "created_at");
--> statement-breakpoint
-- One live hold per draft text: holding the same text twice returns the first hold.
CREATE UNIQUE INDEX IF NOT EXISTS "held_sends_live_uniq" ON "held_sends" USING btree ("workspace_id", "object_id", "content_hash") WHERE "status" IN ('held', 'claimed');
--> statement-breakpoint
ALTER TABLE "check_eval_cases" ADD COLUMN IF NOT EXISTS "cancel_reason" text;
--> statement-breakpoint
ALTER TABLE "check_eval_cases" DROP CONSTRAINT IF EXISTS "check_eval_cases_source_check";
--> statement-breakpoint
ALTER TABLE "check_eval_cases" ADD CONSTRAINT "check_eval_cases_source_check" CHECK ("source" IN ('ask_card', 'past_draft', 'rehearsal', 'cancel'));
