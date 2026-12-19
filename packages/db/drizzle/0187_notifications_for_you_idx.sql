-- GET /api/for-you reads one person's live For You cards with
--   workspace_id = ? AND target_actor_id = ? AND type = 'needs_input'
--   AND status IN ('pending','seen') AND metadata->>'kind' = 'for_you'
-- The only index it could use was notifications_target_actor_idx (target_actor_id, status), so it
-- walked every pending or seen notification of the person (about 11,200 rows on production) and
-- filtered type and kind on the heap to keep about 14 cards.
--
-- This partial index holds only rows that match the For You predicate, so the read touches only
-- those. The predicate repeats the route's filter (apps/dev/src/lib/for-you-visibility.ts,
-- loadVisibleForYou); the database client sends values with prepare off, so each call is planned
-- with the real values and can use the partial index.
--
-- `notifications` is written on every mention and status change, so the build is CONCURRENTLY and
-- alone in its file (MIGRATIONS.md Rule 1). Writers wait for nothing; the build only waits for
-- transactions that were open when it started. IF NOT EXISTS lets a retry follow a failed build.
-- Down: drizzle/down/0187_notifications_for_you_idx_down.sql.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "notifications_for_you_idx"
  ON "notifications" USING btree ("target_actor_id", "workspace_id")
  WHERE "type" = 'needs_input'
    AND "status" IN ('pending', 'seen')
    AND ("metadata" ->> 'kind') = 'for_you';
