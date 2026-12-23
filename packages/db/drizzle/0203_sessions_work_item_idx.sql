-- ON DELETE SET NULL FK sessions.work_item_id -> work_items (0202): a work item's sessions, and the
-- delete of an item, read this index. Partial: most sessions (chat) carry no item.
--
-- Alone in its file: CREATE INDEX CONCURRENTLY (packages/db/MIGRATIONS.md Rule 1).
-- Down: drizzle/down/0203_sessions_work_item_idx_down.sql.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "sessions_work_item_id_idx"
	ON "sessions" USING btree ("work_item_id")
	WHERE "work_item_id" IS NOT NULL;
