-- The one resolver (bet "One access system for agents"): where a stop and the switch of each new
-- protection are kept, and the grant a held send came from.
--
-- access_stops: one row per stop. A row with no resumed_at is live. agent_id null stops the whole
-- workspace. Nothing is deleted when an agent is stopped, so resuming closes the row and the
-- earlier rungs stand again. The row keeps who pressed it and when.
-- access_protections: whether one protection enforces or only counts. No row means it only counts
-- (shadow). decide_by is 30 days after it started in shadow. At deploy every existing workspace
-- gets one shadow row per protection that has a shadow period, started now, so the date counts from
-- deploy and not from the day a person first turns a switch. A workspace made later is seeded when
-- its switches are first read (lazily, from its own creation date). Stop has no shadow, so no row.
-- held_sends.grant_id: the grant that allowed the send. Nullable, no foreign key (the grant may go),
-- so no backfill and no lock concern: adding a nullable column with no default is a catalog change.
--
-- Both new tables are empty at deploy and nothing reads them as a limit until a person presses Stop
-- or turns a protection on, so every answer is the one it is today.
-- Row-level security is on because 0111_enable_rls_public_tables ran before these tables existed.
-- Down: drizzle/down/0203_access_stops_and_protections_down.sql.
CREATE TABLE IF NOT EXISTS "access_stops" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"agent_id" uuid REFERENCES "actors"("id") ON DELETE CASCADE,
	"stopped_by" uuid REFERENCES "actors"("id") ON DELETE SET NULL,
	"stopped_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resumed_by" uuid REFERENCES "actors"("id") ON DELETE SET NULL,
	"resumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "access_stops_live_uniq" ON "access_stops" USING btree ("workspace_id", coalesce("agent_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "resumed_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "access_stops_workspace_idx" ON "access_stops" USING btree ("workspace_id", "resumed_at");
--> statement-breakpoint
ALTER TABLE "access_stops" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "access_protections" (
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"protection" text NOT NULL,
	"mode" text NOT NULL,
	"shadow_started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decide_by" timestamp with time zone NOT NULL,
	"set_by" uuid REFERENCES "actors"("id") ON DELETE SET NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_protections_workspace_id_protection_pk" PRIMARY KEY ("workspace_id", "protection"),
	CONSTRAINT "access_protections_mode_enum" CHECK ("mode" IN ('shadow', 'on')),
	CONSTRAINT "access_protections_id_enum" CHECK ("protection" IN ('stopped', 'outside_content', 'handoff_cap', 'daily_cap', 'batch_hold', 'person_only_changes'))
);
--> statement-breakpoint
ALTER TABLE "access_protections" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
INSERT INTO "access_protections" ("workspace_id", "protection", "mode", "shadow_started_at", "decide_by", "set_at")
SELECT w."id", p."protection", 'shadow', now(), now() + interval '30 days', now()
FROM "workspaces" w
CROSS JOIN (VALUES ('outside_content'), ('handoff_cap'), ('daily_cap'), ('batch_hold'), ('person_only_changes')) AS p("protection")
ON CONFLICT ("workspace_id", "protection") DO NOTHING;
--> statement-breakpoint
ALTER TABLE "held_sends" ADD COLUMN IF NOT EXISTS "grant_id" uuid;
