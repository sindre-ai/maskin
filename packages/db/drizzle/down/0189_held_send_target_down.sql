-- Rollback for 0189_held_send_target.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the sender reads this column at release.
ALTER TABLE "held_sends" DROP COLUMN IF EXISTS "target";
-- DELETE FROM "_migrations" WHERE name = '0189_held_send_target.sql';
