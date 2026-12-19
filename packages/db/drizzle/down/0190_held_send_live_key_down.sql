-- Rollback for 0190_held_send_live_key.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: hold.ts looks a live hold up by kind, agent, integration, identity and
-- target, so with the old index a retry would scan for a row it can no longer find by key.
--
-- The old key is stricter than the new one. If two live rows of the same draft text (a post and an
-- edit, say) exist when this runs, the CREATE fails; settle them first (they release or are
-- cancelled within the 15 minute window).
DROP INDEX IF EXISTS "held_sends_live_uniq";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "held_sends_live_uniq"
	ON "held_sends" USING btree ("workspace_id", "object_id", "content_hash")
	WHERE "status" IN ('held', 'claimed');
-- DELETE FROM "_migrations" WHERE name = '0190_held_send_live_key.sql';
