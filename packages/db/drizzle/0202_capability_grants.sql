-- Capability grants: one row per agent and capability on one ladder (Off, Read, Ask, Check then do,
-- Do and tell, Do), with scope and caps on the same row (bet "One access system for agents").
--
-- A row with narrows false is the agent's own grant (one per agent and capability, no scope, no
-- caps). A row with narrows true is an exception: a scope (audience, initiator), a cap (amount,
-- count per day), or every agent when agent_id is null. An exception only asks, checks or does and
-- tells.
--
-- The table is new and empty and nothing writes to it yet: today's access levels and mandates rows
-- stay the source of truth, so every answer is the one it is today. No lock or backfill concern.
-- Row-level security is on because 0111_enable_rls_public_tables ran before this table existed.
-- Down: drizzle/down/0202_capability_grants_down.sql.
CREATE TABLE IF NOT EXISTS "capability_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"agent_id" uuid REFERENCES "actors"("id") ON DELETE CASCADE,
	"capability" text NOT NULL,
	"rung" text NOT NULL,
	"narrows" boolean DEFAULT false NOT NULL,
	"audience" text,
	"initiator" text,
	"max_amount" numeric,
	"max_per_day" integer,
	"source" text NOT NULL,
	"set_by" uuid REFERENCES "actors"("id") ON DELETE SET NULL,
	"cause" text,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "capability_grants_rung_enum" CHECK ("rung" IN ('off', 'read', 'ask', 'check_then_do', 'do_and_tell', 'do')),
	CONSTRAINT "capability_grants_source_enum" CHECK ("source" IN ('starting', 'person', 'earned', 'system')),
	CONSTRAINT "capability_grants_audience_enum" CHECK ("audience" IS NULL OR "audience" IN ('internal', 'existing_thread', 'warm_contact', 'first_contact', 'public')),
	CONSTRAINT "capability_grants_initiator_enum" CHECK ("initiator" IS NULL OR "initiator" IN ('person', 'routine', 'agent', 'unknown')),
	CONSTRAINT "capability_grants_own_shape" CHECK ("narrows" OR ("agent_id" IS NOT NULL AND "audience" IS NULL AND "initiator" IS NULL AND "max_amount" IS NULL AND "max_per_day" IS NULL)),
	CONSTRAINT "capability_grants_narrows_rung" CHECK (NOT "narrows" OR "rung" IN ('ask', 'check_then_do', 'do_and_tell'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "capability_grants_scope_uniq" ON "capability_grants" USING btree ("workspace_id", coalesce("agent_id", '00000000-0000-0000-0000-000000000000'::uuid), "capability", "narrows", coalesce("audience", ''), coalesce("initiator", ''));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "capability_grants_workspace_capability_idx" ON "capability_grants" USING btree ("workspace_id", "capability");
--> statement-breakpoint
ALTER TABLE "capability_grants" ENABLE ROW LEVEL SECURITY;
