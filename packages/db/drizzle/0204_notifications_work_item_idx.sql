-- ON DELETE SET NULL FK notifications.work_item_id -> work_items (0202). Same shape as the other
-- notification FK indexes (0162, 0167).
--
-- Alone in its file: CREATE INDEX CONCURRENTLY (packages/db/MIGRATIONS.md Rule 1).
-- Down: drizzle/down/0204_notifications_work_item_idx_down.sql.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "notifications_work_item_id_idx"
	ON "notifications" USING btree ("work_item_id")
	WHERE "work_item_id" IS NOT NULL;
