-- Mandates: the rules table of the send gate (spec "Mandates, autonomy and trace", section 4).
--
-- One row is an exception to the ladder (Ask, Check then do, Do and tell) that a tool group's
-- level already gives. A row only tightens a level, except that Check then do on a Draft group is
-- the owner's standing approval. Only an owner or admin writes it; the system may lower a row and
-- never raise one (source 'system', with its cause).
--
-- The table is new and empty, so no lock or backfill concern. A workspace with no rows keeps the
-- answer it has today. Row-level security is on because 0111_enable_rls_public_tables ran before
-- this table existed.
-- Down: drizzle/down/0182_mandates_down.sql.
CREATE TABLE IF NOT EXISTS "mandates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"agent_id" uuid REFERENCES "actors"("id") ON DELETE CASCADE,
	"kind" text NOT NULL,
	"audience" text,
	"initiator" text,
	"tier" text NOT NULL,
	"max_amount" numeric,
	"max_per_day" integer,
	"source" text NOT NULL,
	"set_by" uuid REFERENCES "actors"("id") ON DELETE SET NULL,
	"cause" text,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mandates_tier_enum" CHECK ("tier" IN ('ask', 'check_then_do', 'do_and_tell')),
	CONSTRAINT "mandates_source_enum" CHECK ("source" IN ('starting', 'person', 'earned', 'system')),
	CONSTRAINT "mandates_audience_enum" CHECK ("audience" IS NULL OR "audience" IN ('internal', 'existing_thread', 'warm_contact', 'first_contact', 'public')),
	CONSTRAINT "mandates_initiator_enum" CHECK ("initiator" IS NULL OR "initiator" IN ('person', 'routine', 'agent', 'unknown'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mandates_scope_uniq" ON "mandates" USING btree ("workspace_id", coalesce("agent_id", '00000000-0000-0000-0000-000000000000'::uuid), "kind", coalesce("audience", ''), coalesce("initiator", ''));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mandates_workspace_kind_idx" ON "mandates" USING btree ("workspace_id", "kind");
--> statement-breakpoint
ALTER TABLE "mandates" ENABLE ROW LEVEL SECURITY;
