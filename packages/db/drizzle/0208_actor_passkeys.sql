-- Migration: actor_passkeys — one row per passkey (WebAuthn credential) a person added to their
-- account: credential id, public key, signature counter, optional device label.
-- Additive only (add, then use, never remove): a new table, no existing column or index changes, no
-- backfill. Not hot-listed (MIGRATIONS.md), so plain CREATE INDEX is fine. Cascades with the account
-- so account deletion keeps working.
-- Idempotent — safe to re-run.
-- Down: drizzle/down/0208_actor_passkeys_down.sql.

CREATE TABLE IF NOT EXISTS "actor_passkeys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" uuid NOT NULL REFERENCES "actors"("id") ON DELETE CASCADE,
	"credential_id" text NOT NULL,
	"public_key" text NOT NULL,
	"counter" bigint DEFAULT 0 NOT NULL,
	"transports" text[],
	"label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "actor_passkeys_credential_id_unique" UNIQUE("credential_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "actor_passkeys_actor_idx" ON "actor_passkeys" USING btree ("actor_id");
--> statement-breakpoint
ALTER TABLE "actor_passkeys" ENABLE ROW LEVEL SECURITY;
