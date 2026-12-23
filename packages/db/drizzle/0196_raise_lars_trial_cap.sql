-- Migration: one-record data fix. Give one trial workspace its own usage cap of 2000 USD cents
-- (task "Raise Lars Honoré's trial cap"). The workspace is on the global trial default of 714
-- cents and had used 566 of it, so at 10 to 22 cents a day it would stop between 25 Dec and
-- 1 Jan, before the customer is back on 4 Jan. Raising the global default would lift every trial,
-- so the per-workspace override is the lever. Approved by the CTO on the task.
-- Nothing in the app edits a stored cap, the production database tool is read-only and the
-- workspace is closed to agents, so the deploy path is the one approved way to write it.
-- Writes settings.billing.hard_cap_usd_cents (absent today, so the key is created) to 2000 and
-- nothing else: every other key in settings and in billing (plan, period_start, period_end,
-- trial_state) is kept, because jsonb_set replaces only that one path. No parent object is
-- rebuilt, so key order and sibling values are untouched.
-- Guarded on the workspace id, plan 'trial' and an empty cap. A database without that workspace
-- (staging, dev, CI), a workspace that has since upgraded (plan is no longer 'trial'), or one
-- whose cap has already been written, matches 0 rows: no change, no error.
-- Idempotent: after the first run the cap is no longer empty, so a second run matches 0 rows.
-- The session gate reads a stored cap before the trial default (getWorkspacePlanCap), and no
-- Stripe subscription exists for this workspace, so no webhook rewrites the cap. The trial end is
-- untouched, so the 14 day clock still stops the workspace on 19 Jan if the cap is not reached.
-- The billing usage cache is in memory and the deploy restart clears it.
-- Not on the hot-table list (workspaces is small and not on a webhook path), and it touches one
-- row, so one UPDATE is fine. No triggers / pg_notify.
-- Down: drizzle/down/0196_raise_lars_trial_cap_down.sql.

UPDATE "workspaces"
SET
	"settings" = jsonb_set(
		"settings",
		'{billing,hard_cap_usd_cents}',
		to_jsonb(2000::bigint)
	),
	"updated_at" = now()
WHERE "id" = '72c96d58-56a5-417b-8330-e6f3297d7f60'
	AND "settings" -> 'billing' ->> 'plan' = 'trial'
	AND "settings" -> 'billing' ->> 'hard_cap_usd_cents' IS NULL;
