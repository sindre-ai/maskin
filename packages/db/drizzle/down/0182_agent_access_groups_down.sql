-- Rollback for 0182. The group levels are dropped, so every agent goes back to its one level.
-- A group set above its level (posts Full on a Read row) closes, and one set below it (messages
-- Read on a Full row) opens to the level, so roll back only after the send settings are back.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

ALTER TABLE "agent_grants" DROP COLUMN IF EXISTS "group_levels";
--> statement-breakpoint
ALTER TABLE "integrations" DROP COLUMN IF EXISTS "default_group_levels";
