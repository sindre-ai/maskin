-- Rollback for 0202_capability_grants.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the gate reads this table. With no table (or no rows) the gate answers
-- from the access levels and the mandates rows alone, which is today's answer, so dropping it
-- loosens nothing; every grant a person set after the move would be lost.
-- The file is recorded in "_migrations"; delete its row too if you want to re-apply it.
DROP TABLE IF EXISTS "capability_grants";
-- DELETE FROM "_migrations" WHERE name = '0202_capability_grants.sql';
