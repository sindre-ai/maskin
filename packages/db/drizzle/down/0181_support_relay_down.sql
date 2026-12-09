-- Rollback for 0181_support_relay.sql. Drops the pair table and the two partial indexes. The chats,
-- the relay actors and the copied messages stay as ordinary rows; delete the relay actors by hand
-- (metadata ? 'support_relay') if the feature is abandoned. Roll back the code that reads the
-- pairs first.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

DROP INDEX IF EXISTS "messages_relay_copy_uniq";
DROP INDEX IF EXISTS "actors_support_relay_workspace_uniq";
DROP TABLE IF EXISTS "support_relay_pairs";
