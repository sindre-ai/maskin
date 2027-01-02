-- Rollback for 0217_access_stops_reason.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the page and the resolver read the column. Dropping it loses only the
-- words of an automatic pause; the pause itself (the row) stays.
-- The file is recorded in "_migrations"; delete its row too if you want to re-apply it.
ALTER TABLE "access_stops" DROP COLUMN IF EXISTS "reason";
-- DELETE FROM "_migrations" WHERE name = '0217_access_stops_reason.sql';
