-- Rollback for 0209. Lives under drizzle/down/ so the forward runner never sees it.
-- Dropping the table drops its trigger. Seals are derived from history, so they can be rebuilt.
DROP TABLE IF EXISTS "event_seals";
DROP FUNCTION IF EXISTS event_seals_append_only();
