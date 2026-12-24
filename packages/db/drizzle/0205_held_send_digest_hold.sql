-- Say plainly when a held action goes out (bet "One access system for agents").
--
-- mandates.hold_until_digest and capability_grants.hold_until_digest: a row may choose to hold its
-- sends until the next digest (24 hours at most) instead of the 15 minute undo window. Default
-- false, so every existing row keeps the 15 minute window.
-- held_sends.hold_until_digest: whether this hold was taken under that choice, so a page can say
-- so and the digest can find it. held_sends.digest_opened_at: when a person opened a digest that
-- listed this action. The digest bet writes it, this bet only keeps the place.
--
-- All four are added columns with a constant default or no default, a catalog change on current
-- Postgres, so no lock or backfill concern.
-- Down: drizzle/down/0204_held_send_digest_hold_down.sql.
ALTER TABLE "mandates" ADD COLUMN IF NOT EXISTS "hold_until_digest" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "capability_grants" ADD COLUMN IF NOT EXISTS "hold_until_digest" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "held_sends" ADD COLUMN IF NOT EXISTS "hold_until_digest" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "held_sends" ADD COLUMN IF NOT EXISTS "digest_opened_at" timestamp with time zone;
