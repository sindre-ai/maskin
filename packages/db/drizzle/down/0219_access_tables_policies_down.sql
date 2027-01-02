-- Rollback for 0219_access_tables_policies.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Drops the four workspace policies. The tables go back to row security on with no policy (the state
-- 0212, 0213 and 0218 created them in).
CREATE OR REPLACE PROCEDURE disable_access_tables_policies()
LANGUAGE plpgsql AS $$
DECLARE
	tbl text;
BEGIN
	FOREACH tbl IN ARRAY ARRAY['capability_grants', 'access_stops', 'access_protections', 'agent_caps'] LOOP
		SET LOCAL lock_timeout = '5s';
		EXECUTE format('DROP POLICY IF EXISTS workspace_isolation ON public.%I', tbl);
		COMMIT;
	END LOOP;
END $$;
--> statement-breakpoint
CALL disable_access_tables_policies();
--> statement-breakpoint
DROP PROCEDURE disable_access_tables_policies();
