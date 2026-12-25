-- Migration: emailed sign-in link. Reuses password_reset_tokens for a second purpose, so the token
-- code and the one-time rule are the same. Three additive or relaxing changes, no data moves:
--   purpose  text, default 'reset' (every existing row and every old writer stays a reset token)
--   email    text, set only on 'link' tokens (the address the link was sent to)
--   actor_id now nullable, because a link sent to an address with no account yet has no actor
-- A check keeps the two purposes apart: a reset token needs an actor, a link token needs an email.
-- The table is small and not hot-listed (MIGRATIONS.md): plain DDL is fine.
-- Idempotent — safe to re-run.
-- Down: drizzle/down/0207_sign_in_link_tokens_down.sql.

ALTER TABLE "password_reset_tokens" ADD COLUMN IF NOT EXISTS "purpose" text DEFAULT 'reset' NOT NULL;
--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ADD COLUMN IF NOT EXISTS "email" text;
--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ALTER COLUMN "actor_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "password_reset_tokens" DROP CONSTRAINT IF EXISTS "password_reset_tokens_purpose_enum";
--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_purpose_enum" CHECK ("purpose" IN ('reset', 'link'));
--> statement-breakpoint
ALTER TABLE "password_reset_tokens" DROP CONSTRAINT IF EXISTS "password_reset_tokens_target";
--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_target" CHECK (("purpose" = 'reset' AND "actor_id" IS NOT NULL) OR ("purpose" = 'link' AND "email" IS NOT NULL));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "password_reset_tokens_link_email_idx" ON "password_reset_tokens" USING btree ("email");
