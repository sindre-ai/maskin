-- Migration: one-record data fix. Repair the stored billing period for the founders' Mesh Firm
-- workspace (task "Repair Mesh Firm stored billing period"). The stored period start was
-- 31 Oct 2026 10:52 UTC, so the billing page showed 100% used and "Work will wait at 100%".
-- Nothing in the app edits a stored period, the production database tool is read-only and the
-- workspace is closed to agents, so the deploy path is the one approved way to write it.
-- Writes settings.billing.period_start and period_end to the Stripe current period
-- (1796035941 to 1798714341, 30 Nov 2026 10:52 UTC to 31 Dec 2026 10:52 UTC) and nothing else:
-- every other key in settings and in billing (plan, status, hard_cap_usd_cents, stripe_customer_id,
-- stripe_subscription_id, credit_balance_cents, linkedin_addon_item_id) is kept, because jsonb_set
-- replaces only those two paths. No parent object is rebuilt, so key order and sibling values are
-- untouched.
-- The handler fix that reads the period from the Stripe line item (PR 4012) is deployed, so a later
-- paid-invoice event will not put the old start back.
-- Guarded on the workspace id and the old period_start. A database without that workspace
-- (staging, dev, CI), or one whose start has already moved, matches 0 rows: no change, no error.
-- Idempotent: after the first run the old start is gone, so a second run matches 0 rows.
-- Not on the hot-table list (workspaces is small and not on a webhook path), and it touches one
-- row, so one UPDATE is fine. No triggers / pg_notify.
-- Down: drizzle/down/0197_repair_mesh_firm_billing_period_down.sql.

UPDATE "workspaces"
SET
	"settings" = jsonb_set(
		jsonb_set("settings", '{billing,period_start}', to_jsonb(1796035941::bigint)),
		'{billing,period_end}',
		to_jsonb(1798714341::bigint)
	),
	"updated_at" = now()
WHERE "id" = '369d2e23-d76c-4c71-807e-ab1698f18b1c'
	AND "settings" -> 'billing' ->> 'period_start' = '1793443941';
