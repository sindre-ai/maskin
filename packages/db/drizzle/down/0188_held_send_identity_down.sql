-- Rollback for 0188_held_send_identity.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the sender reads this column at release.
ALTER TABLE "held_sends" DROP COLUMN IF EXISTS "identity_slug";
ALTER TABLE "held_sends" DROP COLUMN IF EXISTS "integration_id";
-- DELETE FROM "_migrations" WHERE name = '0188_held_send_identity.sql';
