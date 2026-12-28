-- Rollback for 0212. Puts the three-value reason check back. Rows that carry behind_pace would fail
-- it, so they are deleted first: they are the sweep's decision log only, and the sweep writes
-- them again if the target is still behind.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

DELETE FROM "next_step_sweep_claims" WHERE "reason" = 'behind_pace';
--> statement-breakpoint
ALTER TABLE "next_step_sweep_claims" DROP CONSTRAINT IF EXISTS "next_step_sweep_claims_reason_check";
--> statement-breakpoint
ALTER TABLE "next_step_sweep_claims" ADD CONSTRAINT "next_step_sweep_claims_reason_check" CHECK ("reason" IN ('step_overdue', 'no_next_step', 'task_ready'));
