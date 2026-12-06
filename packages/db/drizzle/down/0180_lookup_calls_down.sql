-- Rollback for 0180_lookup_calls.sql. Drops every recorded lookup call, which also forgets how many
-- free lookups each person has used: roll back the code that writes them first, and expect the free
-- allowance to start again from nothing.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

DROP TABLE IF EXISTS "lookup_calls";
