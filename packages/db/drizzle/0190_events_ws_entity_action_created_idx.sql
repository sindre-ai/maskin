-- Disk IO relief (14 Dec 2026): event lookups filtered on workspace_id + entity_type +
-- action plus one or two JSONB paths scanned most of the 2 GB events table. The prefix
-- lets the planner narrow to one action's rows before the JSONB filter; created_at is
-- appended for the callers that also bound a time window.
--
-- Alone in its file: CREATE INDEX CONCURRENTLY (packages/db/MIGRATIONS.md Rule 1).
-- Down: drizzle/down/0190_events_ws_entity_action_created_idx_down.sql.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "events_ws_entity_action_created_idx"
	ON "events" USING btree ("workspace_id", "entity_type", "action", "created_at");
