-- Rollback for 0182_mandates.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the send gate reads this table on every send. A gate with no table
-- falls back to the group level alone, so dropping it loosens nothing that was not allowed before
-- the rules existed, but every row an owner set is lost. Then drop the table.
-- The file is recorded in "_migrations"; delete its row too if you want to re-apply it.
DROP TABLE IF EXISTS "mandates";
-- DELETE FROM "_migrations" WHERE name = '0182_mandates.sql';
