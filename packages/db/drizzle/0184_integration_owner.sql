-- Integration owner: the one agent that checks an integration and reports on it.
--
-- Additive and nullable: no row is rewritten, so every integration keeps working with no owner
-- until a person picks one. Deleting the agent clears the owner.
-- Down: drizzle/down/0184_integration_owner_down.sql.

ALTER TABLE "integrations" ADD COLUMN IF NOT EXISTS "owner_actor_id" uuid;
--> statement-breakpoint
ALTER TABLE "integrations"
	ADD CONSTRAINT "integrations_owner_actor_id_actors_id_fk"
	FOREIGN KEY ("owner_actor_id") REFERENCES "actors"("id") ON DELETE SET NULL;
