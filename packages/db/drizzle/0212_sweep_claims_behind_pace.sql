-- The sweep now also finds an open target that is under its pace line and wakes the driver of the
-- bet it measures (bet "Agents drive goals between messages", task "Wake the driver when a goal is
-- behind"), so a claim row can carry the reason behind_pace. Only the CHECK list on
-- next_step_sweep_claims.reason widens; no row changes.
--
-- Additive: every existing row (step_overdue, no_next_step, task_ready) still passes the new check.
-- The table is the sweep's own log, small, and not on the hot-tables list (see MIGRATIONS.md), so
-- plain DDL is fine. Down: drizzle/down/0212_sweep_claims_behind_pace_down.sql.

ALTER TABLE "next_step_sweep_claims" DROP CONSTRAINT IF EXISTS "next_step_sweep_claims_reason_check";
--> statement-breakpoint
ALTER TABLE "next_step_sweep_claims" ADD CONSTRAINT "next_step_sweep_claims_reason_check" CHECK ("reason" IN ('step_overdue', 'no_next_step', 'task_ready', 'behind_pace'));
