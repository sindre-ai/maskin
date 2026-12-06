-- Rollback for 0180_lookup_calls.sql. Drops every recorded lookup call and the per-person free-use
-- counts, so the free allowance starts again from nothing: roll back the code that writes them first.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

DROP TABLE IF EXISTS "lookup_free_uses";
DROP TABLE IF EXISTS "lookup_calls";
