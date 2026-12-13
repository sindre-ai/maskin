-- Rollback for 0184_lift_eg_trial_cap.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- The same guarded write the other way: hard_cap_usd_cents from 2214 back to 1500, only while the
-- workspace is still on the trial plan. One record; every other key is kept.
UPDATE "workspaces"
SET
	"settings" = jsonb_set(
		"settings",
		'{billing,hard_cap_usd_cents}',
		to_jsonb(1500::bigint)
	),
	"updated_at" = now()
WHERE "id" = '0f8308ee-0a47-4ae6-bf65-98967d7286fd'
	AND "settings" -> 'billing' ->> 'plan' = 'trial'
	AND "settings" -> 'billing' ->> 'hard_cap_usd_cents' = '2214';
