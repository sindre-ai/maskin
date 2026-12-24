-- The daily usage snapshot used to claim its day with a row in events and delete the row again to
-- retry after a failed send. History must not be deleted (next migration locks it), and this claim
-- is monitoring, not audit. It gets its own table: one row per workspace per day, the figures in
-- the row. Additive; nothing reads the old events rows except the job that wrote them.
-- Down: drizzle/down/0206_workspace_usage_snapshot_claims_down.sql.

CREATE TABLE IF NOT EXISTS "workspace_usage_snapshot_claims" (
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"day" date NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL DEFAULT now(),
	PRIMARY KEY ("workspace_id", "day")
);
