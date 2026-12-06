-- Rollback for 0183_check_before_release.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the check route, the shadow check and the eval run write here.
-- Rows are dropped with the tables; the replay set can be rebuilt from the event log.
-- The file is recorded in "_migrations"; delete its row too if you want to re-apply it.
DROP TABLE IF EXISTS "check_eval_cases";
DROP TABLE IF EXISTS "check_results";
-- DELETE FROM "_migrations" WHERE name = '0183_check_before_release.sql';
