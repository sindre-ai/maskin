-- Migration: actor_identities — one row per way a person signs in to an account (Google, Microsoft,
-- Apple, emailed link, passkey), keyed by the provider name and the provider's own user id.
-- Step one of three (add, then use, never remove): nothing reads or writes the table yet beyond the
-- new lookup helper, password accounts need no row, and no existing column or index changes.
-- Also adds a plain index on lower(actors.email) so the case-insensitive sign-in lookup stays an
-- index scan. Neither table is hot-listed (MIGRATIONS.md): plain CREATE INDEX is fine, no backfill.
-- A unique index on lower(email) is NOT added here: a person decides on the list of accounts whose
-- emails differ only by case first.
-- Idempotent — safe to re-run.
-- Down: drizzle/down/0206_actor_identities_down.sql.

CREATE TABLE IF NOT EXISTS "actor_identities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" uuid NOT NULL REFERENCES "actors"("id") ON DELETE CASCADE,
	"provider" text NOT NULL,
	"provider_user_id" text NOT NULL,
	"email" text,
	"email_verified" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "actor_identities_provider_user_unique" UNIQUE("provider", "provider_user_id"),
	CONSTRAINT "actor_identities_actor_provider_unique" UNIQUE("actor_id", "provider")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "actor_identities_actor_idx" ON "actor_identities" USING btree ("actor_id");
--> statement-breakpoint
ALTER TABLE "actor_identities" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "actors_email_lower_idx" ON "actors" USING btree (lower("email"));
