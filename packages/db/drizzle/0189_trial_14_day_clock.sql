-- Migration: the trial becomes 14 days, and its clock is now enforced in
-- apps/dev/src/lib/llm-routing.ts checkPlanCap (14 days and the 50 kr one-time budget, whichever
-- ends first). This is the one-time settings write that gives existing workspaces the new window.
-- Two rules, each forward-only and idempotent:
--   1. A started trial still inside its window moves to at least 14 days from its original
--      period_start. It never shortens: a promo trial sold with a longer length keeps its longer
--      end. A trial that already ended is left ended.
--   2. A free workspace (effective trial: plan missing or 'trial') with no numeric period_end and
--      not waiting for a card gets a window from the deploy: trial_state 'started', period_start
--      the deploy time, period_end the deploy time + 14 days. An awaiting_card sign-up, a paid
--      plan and an enterprise workspace are untouched.
-- Both are settings-only: no schema change, no Stripe write (a card or promo trial has no
-- subscription, and nothing ends a trial in Stripe), no event. now() is the deploy time.
-- Not a hot table (workspaces is small and not on a webhook path). No pg_notify.
-- No down migration: this grants customers a longer trial; undoing it would cut trials short and
-- there is no single prior value to restore.

-- 1. Extend every still-running trial to at least 14 days from its original start.
UPDATE "workspaces"
SET
	"settings" = jsonb_set(
		"settings",
		'{billing,period_end}',
		to_jsonb(
			GREATEST(
				("settings" -> 'billing' ->> 'period_end')::bigint,
				("settings" -> 'billing' ->> 'period_start')::bigint + 14 * 24 * 60 * 60
			)
		)
	),
	"updated_at" = now()
WHERE "settings" -> 'billing' ->> 'plan' = 'trial'
	AND "settings" -> 'billing' ->> 'trial_state' = 'started'
	AND "enterprise_granted" = false
	AND jsonb_typeof("settings" -> 'billing' -> 'period_start') = 'number'
	AND jsonb_typeof("settings" -> 'billing' -> 'period_end') = 'number'
	AND ("settings" -> 'billing' ->> 'period_end')::bigint > extract(epoch from now())::bigint
	AND ("settings" -> 'billing' ->> 'period_start')::bigint + 14 * 24 * 60 * 60
		> ("settings" -> 'billing' ->> 'period_end')::bigint;

-- 2. Give every free workspace with no end date a 14 day window from the deploy.
UPDATE "workspaces"
SET
	"settings" = jsonb_set(
		"settings",
		'{billing}',
		coalesce("settings" -> 'billing', '{}'::jsonb) || jsonb_build_object(
			'plan', 'trial',
			'trial_state', 'started',
			'period_start', extract(epoch from now())::bigint,
			'period_end', extract(epoch from now())::bigint + 14 * 24 * 60 * 60
		)
	),
	"updated_at" = now()
WHERE "enterprise_granted" = false
	AND coalesce("settings" -> 'billing' ->> 'trial_state', '') <> 'awaiting_card'
	AND (
		"settings" -> 'billing' ->> 'plan' IS NULL
		OR "settings" -> 'billing' ->> 'plan' = 'trial'
	)
	AND (
		"settings" -> 'billing' -> 'period_end' IS NULL
		OR jsonb_typeof("settings" -> 'billing' -> 'period_end') <> 'number'
	);
