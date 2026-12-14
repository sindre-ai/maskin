-- Dress rehearsal runs (bet "Mandates, autonomy and trace for every actor", task 10).
--
-- A rehearsed write has no draft object: the gate captures it and nothing is sent. The capture and
-- the owner's verdict live in check_eval_cases beside the shadow verdict, so there is no second
-- store. A case is keyed by the object it came from (ask_card, past_draft, cancel) or by the gate
-- decision event it belongs to (rehearsal), exactly one of the two set.
--
-- person_verdict gains 'pending': a rehearsal case waits for the owner's good, edit or reject tap,
-- and a pending case counts toward nothing in the score.
--
-- Not a hot table; the table is small and the new indexes are plain. Down:
-- drizzle/down/0187_rehearsal_capture_down.sql.
ALTER TABLE "check_eval_cases" ALTER COLUMN "object_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "check_eval_cases" ADD COLUMN IF NOT EXISTS "decision_event_id" bigint;
--> statement-breakpoint
ALTER TABLE "check_eval_cases" ADD COLUMN IF NOT EXISTS "tool" text;
--> statement-breakpoint
ALTER TABLE "check_eval_cases" ADD COLUMN IF NOT EXISTS "flow_id" uuid;
--> statement-breakpoint
ALTER TABLE "check_eval_cases" DROP CONSTRAINT IF EXISTS "check_eval_cases_person_verdict_check";
--> statement-breakpoint
ALTER TABLE "check_eval_cases" ADD CONSTRAINT "check_eval_cases_person_verdict_check"
	CHECK ("person_verdict" IN ('as_is','edited','rejected','pending'));
--> statement-breakpoint
ALTER TABLE "check_eval_cases" ADD CONSTRAINT "check_eval_cases_one_key_check"
	CHECK (("object_id" IS NOT NULL) <> ("decision_event_id" IS NOT NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "check_eval_cases_decision_idx"
	ON "check_eval_cases" USING btree ("workspace_id", "decision_event_id")
	WHERE "decision_event_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "check_eval_cases_flow_idx"
	ON "check_eval_cases" USING btree ("workspace_id", "flow_id", "kind");
