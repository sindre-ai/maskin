-- Capability grants, second step: a default row and a chat lift (bet "One access system for
-- agents", task "Move old levels and rows into grants", CTO conditions of 24 Dec 2026).
--
-- 1. The default row. An own grant (narrows false) may now have no agent, and only then it is the
--    row for agents added later. It keeps every other column null: no scope, no cap, no chat, no
--    expiry. The gate never reads it for an agent that exists (viewGrants skips it), so no agent
--    can end up with more than before.
-- 2. The chat lift. Two nullable columns, expires_at and conversation_id (cascade with the chat).
--    The chat goes into the unique index, so a lift sits beside the agent's own grant. A row with
--    a chat must have an expiry, so a lift can never be permanent, and it is an own-type grant of
--    one agent (never an exception, never a default). Only a lift may expire: an own grant with an
--    expiry and no chat is refused, so a grant can never lapse and silently fall back to the old level.
--
-- The table is still empty and nothing reads these columns for a decision yet, so nothing opens.
-- Additive on an empty table: no lock or backfill concern.
-- Down: drizzle/down/0206_capability_grants_default_and_lift_down.sql.
ALTER TABLE "capability_grants" ADD COLUMN IF NOT EXISTS "expires_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "capability_grants" ADD COLUMN IF NOT EXISTS "conversation_id" uuid REFERENCES "conversations"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "capability_grants" DROP CONSTRAINT IF EXISTS "capability_grants_own_shape";
--> statement-breakpoint
ALTER TABLE "capability_grants" ADD CONSTRAINT "capability_grants_own_shape" CHECK ("narrows" OR ("audience" IS NULL AND "initiator" IS NULL AND "max_amount" IS NULL AND "max_per_day" IS NULL AND "action_types" IS NULL AND ("agent_id" IS NOT NULL OR ("conversation_id" IS NULL AND "expires_at" IS NULL))));
--> statement-breakpoint
ALTER TABLE "capability_grants" DROP CONSTRAINT IF EXISTS "capability_grants_lift_expires";
--> statement-breakpoint
ALTER TABLE "capability_grants" ADD CONSTRAINT "capability_grants_lift_expires" CHECK ("conversation_id" IS NULL OR "expires_at" IS NOT NULL);
--> statement-breakpoint
ALTER TABLE "capability_grants" DROP CONSTRAINT IF EXISTS "capability_grants_lift_shape";
--> statement-breakpoint
ALTER TABLE "capability_grants" ADD CONSTRAINT "capability_grants_lift_shape" CHECK ("conversation_id" IS NULL OR (NOT "narrows" AND "agent_id" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "capability_grants" DROP CONSTRAINT IF EXISTS "capability_grants_only_lift_expires";
--> statement-breakpoint
ALTER TABLE "capability_grants" ADD CONSTRAINT "capability_grants_only_lift_expires" CHECK ("expires_at" IS NULL OR "conversation_id" IS NOT NULL);
--> statement-breakpoint
DROP INDEX IF EXISTS "capability_grants_scope_uniq";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "capability_grants_scope_uniq" ON "capability_grants" USING btree ("workspace_id", coalesce("agent_id", '00000000-0000-0000-0000-000000000000'::uuid), "capability", "narrows", coalesce("audience", ''), coalesce("initiator", ''), coalesce("conversation_id", '00000000-0000-0000-0000-000000000000'::uuid));
