-- Database-level tenant isolation, step 3 (bet 9be40592, task e04fb7cb), part 2 of 4.
-- Index for the workspace policy and for deleting a workspace's edges. CONCURRENTLY, alone in its
-- file, per MIGRATIONS.md Rule 1: writes to relationships are not blocked while it builds.
-- IF NOT EXISTS so a failed build that left an INVALID index does not block the retry.
-- Down: drizzle/down/0210_relationships_workspace_idx_down.sql.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "relationships_workspace_idx"
	ON "relationships" USING btree ("workspace_id");
