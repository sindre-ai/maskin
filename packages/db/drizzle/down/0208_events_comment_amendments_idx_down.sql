-- Rollback for 0208. Lives under drizzle/down/ so the forward runner never sees it.
DROP INDEX CONCURRENTLY IF EXISTS "events_comment_amendments_idx";
