-- Rollback for 0203_access_stops_and_protections.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the resolver reads both tables. With no tables the resolver sees no
-- stop and every protection in shadow, which is today's answer, so dropping loosens nothing that
-- ran before. A stop a person pressed would be lost, so resume first if one is live.
-- The file is recorded in "_migrations"; delete its row too if you want to re-apply it.
ALTER TABLE "held_sends" DROP COLUMN IF EXISTS "grant_id";
DROP TABLE IF EXISTS "access_protections";
DROP TABLE IF EXISTS "access_stops";
-- DELETE FROM "_migrations" WHERE name = '0203_access_stops_and_protections.sql';
