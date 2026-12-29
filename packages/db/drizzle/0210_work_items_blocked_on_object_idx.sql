-- work_items.blocked_on_object_id -> objects.id is ON DELETE SET NULL (0207), and nothing indexed
-- the column, so every deleted object scanned all of work_items. Same cause as 0167 and 0168: the
-- objects step of a workspace delete runs out of time.
--
-- Partial on IS NOT NULL: most work items are not blocked on an object.
--
-- Alone in its file (MIGRATIONS.md Rule 1). Down: drizzle/down/0210_work_items_blocked_on_object_idx_down.sql.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "work_items_blocked_on_object_idx"
	ON "work_items" USING btree ("blocked_on_object_id")
	WHERE "blocked_on_object_id" IS NOT NULL;
