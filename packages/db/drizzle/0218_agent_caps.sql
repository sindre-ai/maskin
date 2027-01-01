-- Daily caps a person sets per agent (bet "One access system for agents", task "Cap sends and
-- spend, pause on bursts"). One row per agent: send_cap (10, 20 or 50 sends a day), spend_cap
-- (500 or 2000 kr a day) and spend_cap_none (a person picked no spend cap). No row means the
-- defaults in the resolver (20 sends, 500 kr). Only a person writes a row.
-- New table, empty at deploy, so every answer is the one it is today (the daily cap itself stays
-- in shadow until a person turns it on). No lock or backfill concern.
-- Row-level security is on because 0111_enable_rls_public_tables ran before this table existed.
-- Down: drizzle/down/0218_agent_caps_down.sql.
CREATE TABLE IF NOT EXISTS "agent_caps" (
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"agent_id" uuid NOT NULL REFERENCES "actors"("id") ON DELETE CASCADE,
	"send_cap" integer,
	"spend_cap" integer,
	"spend_cap_none" boolean DEFAULT false NOT NULL,
	"set_by" uuid REFERENCES "actors"("id") ON DELETE SET NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_caps_workspace_id_agent_id_pk" PRIMARY KEY ("workspace_id", "agent_id"),
	CONSTRAINT "agent_caps_send_cap_positive" CHECK ("send_cap" IS NULL OR "send_cap" > 0),
	CONSTRAINT "agent_caps_spend_cap_positive" CHECK ("spend_cap" IS NULL OR "spend_cap" > 0)
);
--> statement-breakpoint
ALTER TABLE "agent_caps" ENABLE ROW LEVEL SECURITY;
