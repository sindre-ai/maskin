-- Rollback for 0180_extend_lars_trial_end.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- The same guarded write the other way: period_end from 1797932612 back to 1796723012 (Tue 8 Dec
-- 2026 10:43 CET), only while the workspace is still a started trial. One record; every other
-- key is kept.
UPDATE "workspaces"
SET
	"settings" = jsonb_set(
		"settings",
		'{billing,period_end}',
		to_jsonb(1796723012::bigint)
	),
	"updated_at" = now()
WHERE "id" = '72c96d58-56a5-417b-8330-e6f3297d7f60'
	AND "settings" -> 'billing' ->> 'plan' = 'trial'
	AND "settings" -> 'billing' ->> 'trial_state' = 'started'
	AND "settings" -> 'billing' ->> 'period_end' = '1797932612';
