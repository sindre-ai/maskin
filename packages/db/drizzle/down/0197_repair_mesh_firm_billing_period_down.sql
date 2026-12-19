-- Rollback for 0197_repair_mesh_firm_billing_period.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Puts the stored period back to what it was before the repair (start 1793443941,
-- end 1796035941, 31 Oct 2026 10:52 UTC to 30 Nov 2026 10:52 UTC) and nothing else:
-- jsonb_set replaces only those two paths, so every other key in settings and in billing is kept.
-- Guarded on the workspace id and the value the forward run wrote.
-- One record; every other key is kept.

UPDATE "workspaces"
SET
	"settings" = jsonb_set(
		jsonb_set("settings", '{billing,period_start}', to_jsonb(1793443941::bigint)),
		'{billing,period_end}',
		to_jsonb(1796035941::bigint)
	),
	"updated_at" = now()
WHERE "id" = '369d2e23-d76c-4c71-807e-ab1698f18b1c'
	AND "settings" -> 'billing' ->> 'period_start' = '1796035941';
