-- Agent access groups: an optional level per named group of actions, inside the one access row.
--
-- LinkedIn posts at Full while messages stay at Draft, for example. A group left out follows the
-- level of the row. Two nullable json columns, no new table and no backfill: every existing row
-- has no groups, so every agent keeps exactly the access it had.
-- Down: drizzle/down/0182_agent_access_groups_down.sql.

ALTER TABLE "agent_grants" ADD COLUMN IF NOT EXISTS "group_levels" jsonb;
--> statement-breakpoint
ALTER TABLE "integrations" ADD COLUMN IF NOT EXISTS "default_group_levels" jsonb;
