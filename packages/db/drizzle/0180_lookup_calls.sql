-- Prospecting lookups charged once per call (task "Charge each lookup once, per call").
-- One row per charged lookup, keyed on the caller's call id per workspace, so a retried call is one
-- row and one debit. source: 'free' (per-person free allowance, carries free_key_hash, a keyed hash
-- of the normalised email and never the email), 'tier' (included lookups of a prospecting tier) or
-- 'credit' (workspace credit balance; price_charged_cents is the USD cents taken).
-- No names and no company numbers are stored.
-- New, empty table, additive, not on the hot-tables list (see MIGRATIONS.md), so plain DDL is fine.
-- The table is written by new code only; nothing reads it until that code ships, so a revert of the
-- code leaves it unused. Row-level security is on because 0111_enable_rls_public_tables ran first.
-- Down: drizzle/down/0180_lookup_calls_down.sql.

CREATE TABLE IF NOT EXISTS "lookup_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"call_id" text NOT NULL,
	"call_name" text NOT NULL,
	"actor_id" uuid REFERENCES "actors"("id") ON DELETE SET NULL,
	"session_id" uuid REFERENCES "sessions"("id") ON DELETE SET NULL,
	"source" text NOT NULL,
	"price_charged_cents" integer DEFAULT 0 NOT NULL,
	"free_key_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lookup_calls_source_check" CHECK ("source" IN ('free','tier','credit')),
	CONSTRAINT "lookup_calls_free_key_check" CHECK (("source" = 'free') = ("free_key_hash" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "lookup_calls_workspace_call_uniq" ON "lookup_calls" USING btree ("workspace_id","call_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lookup_calls_free_key_idx" ON "lookup_calls" USING btree ("free_key_hash") WHERE "free_key_hash" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lookup_calls_workspace_source_created_idx" ON "lookup_calls" USING btree ("workspace_id","source","created_at");
--> statement-breakpoint
ALTER TABLE "lookup_calls" ENABLE ROW LEVEL SECURITY;
