-- Migration: one-record data fix. Lift one trial workspace's stored usage cap from 1500 to 2214
-- USD cents (about 7 dollars of extra headroom) so a pilot customer's scheduled reads can run
-- again. Approved by the CTO and the CCO on the usage cap task. Nothing in the app edits a stored
-- cap, the production database tool is read-only and the workspace is closed to agents, so the
-- deploy path is the one approved way to write it.
-- Writes settings.billing.hard_cap_usd_cents from 1500 to 2214 and nothing else: every other key in
-- settings and in billing (plan, period_start, trial state) is kept, because jsonb_set replaces
-- only that one path.
-- Guarded on the workspace id, plan 'trial' and the old value. A database without that workspace
-- (staging, dev, CI), a workspace that has since upgraded (plan is no longer 'trial'), or one whose
-- cap already differs, matches 0 rows: no change, no error.
-- Idempotent: after the first run the old value is gone, so a second run matches 0 rows.
-- The session gate reads the stored cap before the plan default, and no Stripe subscription exists
-- for this workspace, so no webhook rewrites the cap. The billing usage cache is in memory and the
-- deploy restart clears it.
-- Not on the hot-table list (workspaces is small and not on a webhook path), and it touches one
-- row, so one UPDATE is fine. No triggers / pg_notify.
-- Down: drizzle/down/0184_lift_eg_trial_cap_down.sql.

UPDATE "workspaces"
SET
	"settings" = jsonb_set(
		"settings",
		'{billing,hard_cap_usd_cents}',
		to_jsonb(2214::bigint)
	),
	"updated_at" = now()
WHERE "id" = '0f8308ee-0a47-4ae6-bf65-98967d7286fd'
	AND "settings" -> 'billing' ->> 'plan' = 'trial'
	AND "settings" -> 'billing' ->> 'hard_cap_usd_cents' = '1500';
