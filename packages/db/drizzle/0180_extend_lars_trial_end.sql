-- Migration: one-record data fix. Move one trial workspace's end from Tue 8 Dec 2026 10:43 CET
-- to Tue 22 Dec 2026 10:43 CET (task "Extend Lars's trial end to 22 Dec"). The approved
-- extension is for a prospect who needs the system running until his management has seen it. Nothing
-- in the app edits a trial end, and the production database tool is read-only, so the deploy path
-- is the one approved way to write it.
-- Writes settings.billing.period_end from 1796723012 to 1797932612 (Unix SECONDS, the same unit
-- recordPromoTrialStart and recordTrialStart write) and nothing else: every other key in settings
-- and in billing is kept, because jsonb_set replaces only that one path.
-- Guarded on the workspace id, plan 'trial', trial_state 'started' and the old value. A database
-- without that workspace (staging, dev, CI), a workspace that has since upgraded (plan is no longer
-- 'trial'), or one whose period_end already differs, matches 0 rows: no change, no error.
-- Idempotent: after the first run the old value is gone, so a second run matches 0 rows.
-- Only the in-app period_end decides when a trial ends (a card trial makes no Stripe subscription,
-- and no job or webhook ends trials by date), so no Stripe write is needed. The billing usage cache
-- is in memory and the deploy restart clears it.
-- Not on the hot-table list (workspaces is small and not on a webhook path), and it touches one
-- row, so one UPDATE is fine. No triggers / pg_notify.
-- Down: drizzle/down/0180_extend_lars_trial_end_down.sql.

UPDATE "workspaces"
SET
	"settings" = jsonb_set(
		"settings",
		'{billing,period_end}',
		to_jsonb(1797932612::bigint)
	),
	"updated_at" = now()
WHERE "id" = '72c96d58-56a5-417b-8330-e6f3297d7f60'
	AND "settings" -> 'billing' ->> 'plan' = 'trial'
	AND "settings" -> 'billing' ->> 'trial_state' = 'started'
	AND "settings" -> 'billing' ->> 'period_end' = '1796723012';
