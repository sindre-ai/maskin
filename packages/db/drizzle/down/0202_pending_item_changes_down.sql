-- Rollback for 0202_pending_item_changes.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the lock guard and the approve routes write to this table. Any change
-- still waiting for a person is lost (the item itself is untouched, the agent can ask again).
DROP TABLE IF EXISTS "pending_item_changes";
-- DELETE FROM "_migrations" WHERE name = '0202_pending_item_changes.sql';
