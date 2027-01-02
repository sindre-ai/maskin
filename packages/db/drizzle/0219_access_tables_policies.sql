-- Database-level tenant isolation, step 4 (bet 9be40592), tables added by the access bet
-- (bet da90d7d4, "One access system for agents") after the policy sweep of 0207 had run.
--
-- 0212_capability_grants.sql, 0213_access_stops_and_protections.sql and 0218_agent_caps.sql create
-- capability_grants, access_stops, access_protections and agent_caps with row security on and no
-- policy. Once the runtime login is live that means it sees nothing and every insert is refused
-- ("new row violates row-level security policy for table access_protections"), so the protections
-- routes and the access gate answer 500.
--
-- Each table gets workspace_isolation, the same policy 0207 puts on every table with a workspace_id
-- column: rows visible and writable only when workspace_id equals app.workspace_id; an empty or
-- missing setting matches nothing. All four tables have a workspace_id column.
--
-- System writers: the lazy seeding of access_protections and the resolver read and write these
-- tables inside the request's scoped transaction, so they always carry the workspace setting. The
-- workspace purge uses the owner connection built at boot, which owns these tables and skips their
-- policies.
--
-- Locking: each table is changed in its own transaction with a 5s lock_timeout, like 0207 and 0214.
-- Safe to run twice. Nothing rewrites rows or builds an index. FORCE is not set: no system path
-- needs it.
--
-- Down: drizzle/down/0219_access_tables_policies_down.sql.
CREATE OR REPLACE PROCEDURE enable_access_tables_policies()
LANGUAGE plpgsql AS $$
DECLARE
	tbl text;
BEGIN
	FOREACH tbl IN ARRAY ARRAY['capability_grants', 'access_stops', 'access_protections', 'agent_caps'] LOOP
		SET LOCAL lock_timeout = '5s';
		EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
		EXECUTE format('DROP POLICY IF EXISTS runtime_interim_all ON public.%I', tbl);
		EXECUTE format('DROP POLICY IF EXISTS workspace_isolation ON public.%I', tbl);
		EXECUTE format(
			'CREATE POLICY workspace_isolation ON public.%I AS PERMISSIVE FOR ALL TO maskin_runtime '
			|| 'USING (workspace_id = nullif(current_setting(''app.workspace_id'', true), '''')::uuid) '
			|| 'WITH CHECK (workspace_id = nullif(current_setting(''app.workspace_id'', true), '''')::uuid)',
			tbl);
		COMMIT;
	END LOOP;
END $$;
--> statement-breakpoint
CALL enable_access_tables_policies();
--> statement-breakpoint
DROP PROCEDURE enable_access_tables_policies();
