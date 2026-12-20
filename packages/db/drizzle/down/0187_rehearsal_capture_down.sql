-- Rollback for 0187_rehearsal_capture.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the rehearsal capture and verdict routes write these columns.
-- Rehearsal rows have no object id, so they cannot satisfy the old NOT NULL: delete them before
-- the column comes back. The other cases are untouched.
DELETE FROM "check_eval_cases" WHERE "object_id" IS NULL;
DROP INDEX IF EXISTS "check_eval_cases_flow_idx";
DROP INDEX IF EXISTS "check_eval_cases_decision_idx";
ALTER TABLE "check_eval_cases" DROP CONSTRAINT IF EXISTS "check_eval_cases_one_key_check";
ALTER TABLE "check_eval_cases" DROP CONSTRAINT IF EXISTS "check_eval_cases_person_verdict_check";
ALTER TABLE "check_eval_cases" ADD CONSTRAINT "check_eval_cases_person_verdict_check"
	CHECK ("person_verdict" IN ('as_is','edited','rejected'));
ALTER TABLE "check_eval_cases" DROP COLUMN IF EXISTS "flow_id";
ALTER TABLE "check_eval_cases" DROP COLUMN IF EXISTS "tool";
ALTER TABLE "check_eval_cases" DROP COLUMN IF EXISTS "decision_event_id";
ALTER TABLE "check_eval_cases" ALTER COLUMN "object_id" SET NOT NULL;
-- DELETE FROM "_migrations" WHERE name = '0187_rehearsal_capture.sql';
