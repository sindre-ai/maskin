-- Rollback for 0196_raise_lars_trial_cap.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- The field was absent before the forward run, so the undo removes the key rather than writing
-- null: the workspace goes back to exactly today's state and reads the global trial default of
-- 714 cents again. Guarded on the workspace id, plan 'trial' and the value the forward run wrote.
-- One record; every other key is kept.
UPDATE "workspaces"
SET
	"settings" = "settings" #- '{billing,hard_cap_usd_cents}',
	"updated_at" = now()
WHERE "id" = '72c96d58-56a5-417b-8330-e6f3297d7f60'
	AND "settings" -> 'billing' ->> 'plan' = 'trial'
	AND "settings" -> 'billing' ->> 'hard_cap_usd_cents' = '2000';
