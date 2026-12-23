-- One record per agent start (bet Every attempt is a record, task 1).
--
-- work_items: which object, which agent, why it started, what it waits for and how it ended.
-- work_item_claims: one row per object a live item covers; the plain unique index on
-- (workspace_id, claim_key) is the "one active item per piece of work" rule. A claim row exists
-- only while its item is live (the service deletes it when the item closes), so no partial index
-- or status column is needed. Live means queued, running, deferred or blocked.
--
-- sessions and notifications each get one nullable column, no default: metadata-only on Postgres,
-- no table rewrite, every existing row reads NULL. The indexes on those two FKs are built
-- CONCURRENTLY in their own files (0203, 0204), per packages/db/MIGRATIONS.md Rule 1. sessions is
-- written on the start and settle path, so the column carries no index in this file.
--
-- work_items and work_item_claims are new, empty and additive. Row level security is switched on
-- because 0111_enable_rls_public_tables ran before these tables existed.
-- Down: drizzle/down/0202_work_items_down.sql.

CREATE TABLE IF NOT EXISTS "work_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"object_id" uuid REFERENCES "objects"("id") ON DELETE SET NULL,
	"assignee_actor_id" uuid NOT NULL REFERENCES "actors"("id") ON DELETE CASCADE,
	"cause" text NOT NULL,
	"trigger_id" uuid REFERENCES "triggers"("id") ON DELETE SET NULL,
	"loop_id" uuid,
	"source_event_id" bigint,
	"source_comment_event_id" bigint,
	"parent_work_item_id" uuid REFERENCES "work_items"("id") ON DELETE SET NULL,
	"parent_session_id" uuid,
	"conversation_id" uuid,
	"dedup_key" text NOT NULL,
	"claim_key" text NOT NULL,
	"mode" text NOT NULL,
	"state" text NOT NULL DEFAULT 'running',
	"attempt_count" integer NOT NULL DEFAULT 1,
	"max_attempts" integer NOT NULL DEFAULT 3,
	"pending_causes" jsonb NOT NULL DEFAULT '[]'::jsonb,
	"coalesced_into" uuid REFERENCES "work_items"("id") ON DELETE SET NULL,
	"deferred_until" timestamp with time zone,
	"deferred_reason" text,
	"blocked_on_actor_id" uuid REFERENCES "actors"("id") ON DELETE SET NULL,
	"blocked_on_object_id" uuid REFERENCES "objects"("id") ON DELETE SET NULL,
	"blocked_on_work_item_id" uuid REFERENCES "work_items"("id") ON DELETE SET NULL,
	"blocked_reason" text,
	"blocked_question" text,
	"last_outcome" jsonb,
	"started_at" timestamp with time zone NOT NULL DEFAULT now(),
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL DEFAULT now(),
	"updated_at" timestamp with time zone NOT NULL DEFAULT now(),
	CONSTRAINT "work_items_state_check" CHECK ("state" IN
		('queued', 'running', 'deferred', 'blocked', 'done', 'failed', 'cancelled', 'coalesced')),
	CONSTRAINT "work_items_mode_check" CHECK ("mode" IN ('shadow', 'enforce')),
	CONSTRAINT "work_items_cause_check" CHECK ("cause" IN
		('trigger_event', 'trigger_cron', 'trigger_reminder', 'mention', 'human_comment',
		 'human_gate', 'handoff', 'manual', 'notification_response', 'sla_stale',
		 'no_dispatch_path', 'backfill'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "work_items_dedup_key_idx"
	ON "work_items" USING btree ("workspace_id", "dedup_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "work_items_object_idx"
	ON "work_items" USING btree ("object_id", "created_at" DESC)
	WHERE "object_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "work_items_live_idx"
	ON "work_items" USING btree ("workspace_id", "assignee_actor_id")
	WHERE "state" IN ('queued', 'running', 'deferred', 'blocked');
--> statement-breakpoint
ALTER TABLE "work_items" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "work_item_claims" (
	"work_item_id" uuid NOT NULL REFERENCES "work_items"("id") ON DELETE CASCADE,
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"claim_key" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL DEFAULT now(),
	PRIMARY KEY ("work_item_id", "claim_key")
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "work_item_claims_claim_key_idx"
	ON "work_item_claims" USING btree ("workspace_id", "claim_key");
--> statement-breakpoint
ALTER TABLE "work_item_claims" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "work_item_id" uuid REFERENCES "work_items"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "attempt" integer;
--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN IF NOT EXISTS "work_item_id" uuid REFERENCES "work_items"("id") ON DELETE SET NULL;
