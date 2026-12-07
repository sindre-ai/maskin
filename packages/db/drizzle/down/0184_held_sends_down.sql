-- Rollback for 0184_held_sends.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the sweep releases from this table and the cancel route writes to it.
-- A send still held when the table goes is lost (the draft stays a draft, nothing is sent), so
-- let the window pass or cancel the held sends first. Eval cases from a cancel are removed so the
-- old source check can be put back.
DELETE FROM "check_eval_cases" WHERE "source" = 'cancel';
ALTER TABLE "check_eval_cases" DROP CONSTRAINT IF EXISTS "check_eval_cases_source_check";
ALTER TABLE "check_eval_cases" ADD CONSTRAINT "check_eval_cases_source_check" CHECK ("source" IN ('ask_card', 'past_draft', 'rehearsal'));
ALTER TABLE "check_eval_cases" DROP COLUMN IF EXISTS "cancel_reason";
DROP TABLE IF EXISTS "held_sends";
-- DELETE FROM "_migrations" WHERE name = '0184_held_sends.sql';
