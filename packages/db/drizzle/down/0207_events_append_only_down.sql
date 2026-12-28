-- Rollback for 0207. Lives under drizzle/down/ so the forward runner never sees it.
-- The scrub of key-shaped strings is not undone (the originals are gone on purpose).
-- The actor foreign key comes back as NOT VALID: history of agents deleted since the lock has
-- no actor row to point at, so existing rows are not checked; new rows are.
DROP TRIGGER IF EXISTS events_append_only ON "events";
DROP FUNCTION IF EXISTS events_append_only();
ALTER TABLE "events" ADD CONSTRAINT "events_actor_id_actors_id_fk"
	FOREIGN KEY ("actor_id") REFERENCES "actors"("id") NOT VALID;
