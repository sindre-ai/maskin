-- Rollback for 0220_held_send_tool_call.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the sweep reads these columns at release. A row of kind "tool_call"
-- that is still held has no way to be replayed once the column is gone, so cancel or let them
-- settle first: SELECT id FROM held_sends WHERE kind = 'tool_call' AND status IN ('held', 'claimed');
ALTER TABLE "held_sends" DROP COLUMN IF EXISTS "tool_args";
ALTER TABLE "held_sends" DROP COLUMN IF EXISTS "tool_name";
-- DELETE FROM "_migrations" WHERE name = '0220_held_send_tool_call.sql';
