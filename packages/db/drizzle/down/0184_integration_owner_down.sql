-- Rollback for 0184. The owner is only a pointer, so dropping it loses no other data.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

ALTER TABLE "integrations" DROP CONSTRAINT IF EXISTS "integrations_owner_actor_id_actors_id_fk";
--> statement-breakpoint
ALTER TABLE "integrations" DROP COLUMN IF EXISTS "owner_actor_id";
