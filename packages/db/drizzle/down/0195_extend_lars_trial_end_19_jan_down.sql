-- Rollback for 0195_extend_lars_trial_end_19_jan.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- The same guarded write the other way: period_end from 1800351812 back to 1797932612 (Tue 22 Dec
-- 2026 10:43 CET), only while the workspace is still a started trial. One record; every other
-- key is kept.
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
	AND "settings" -> 'billing' ->> 'period_end' = '1800351812';
