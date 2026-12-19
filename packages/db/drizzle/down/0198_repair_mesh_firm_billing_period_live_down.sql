-- Rollback for 0198_repair_mesh_firm_billing_period_live.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Puts the stored period back to what it was before this repair (start 1797336117, 15 Dec 2026
-- 12:01 UTC; the end 1798714341 is unchanged by the forward run, because Stripe's live end already
-- matched it) and nothing else: jsonb_set replaces only those two paths, so every other key in
-- settings and in billing is kept.
-- Guarded on the workspace id and the value the forward run wrote.
-- One record; every other key is kept.

UPDATE "workspaces"
SET
	"settings" = jsonb_set(
		jsonb_set("settings", '{billing,period_start}', to_jsonb(1797336117::bigint)),
		'{billing,period_end}',
		to_jsonb(1798714341::bigint)
	),
	"updated_at" = now()
WHERE "id" = '369d2e23-d76c-4c71-807e-ab1698f18b1c'
	AND "settings" -> 'billing' ->> 'period_start' = '1796391891';
