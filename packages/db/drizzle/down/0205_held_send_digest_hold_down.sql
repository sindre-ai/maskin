-- Rollback for 0205_held_send_digest_hold.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the hold path reads hold_until_digest. Without the column every row
-- holds for the 15 minute window again, which is today's answer. A hold taken for a digest stays
-- in the table and is released by the sweep at its stored release time.
-- The file is recorded in "_migrations"; delete its row too if you want to re-apply it.
ALTER TABLE "held_sends" DROP COLUMN IF EXISTS "digest_opened_at";
ALTER TABLE "held_sends" DROP COLUMN IF EXISTS "hold_until_digest";
ALTER TABLE "capability_grants" DROP COLUMN IF EXISTS "hold_until_digest";
ALTER TABLE "mandates" DROP COLUMN IF EXISTS "hold_until_digest";
-- DELETE FROM "_migrations" WHERE name = '0205_held_send_digest_hold.sql';
