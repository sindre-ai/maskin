-- Rollback for 0207_runtime_workspace_policies.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Puts the 0206 state back: the three core tables keep their policies, every other table gets the
-- allow-all runtime_interim_all stand-in again and loses its workspace policy. Row security
-- itself stays on. No rows or columns change.
CREATE OR REPLACE PROCEDURE disable_runtime_workspace_policies()
LANGUAGE plpgsql AS $$
DECLARE
	r record;
BEGIN
	FOR r IN
		SELECT schemaname, tablename, policyname FROM pg_policies
		WHERE schemaname = 'public'
			AND (
				(policyname = 'workspace_isolation' AND tablename NOT IN ('objects', 'events', 'sessions'))
				OR policyname = 'runtime_unscoped'
			)
	LOOP
		SET LOCAL lock_timeout = '5s';
		EXECUTE format('DROP POLICY %I ON %I.%I', r.policyname, r.schemaname, r.tablename);
		COMMIT;
	END LOOP;
	FOR r IN
		SELECT c.relname AS tablename
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = 'public'
			AND c.relkind IN ('r', 'p')
			AND c.relrowsecurity
			AND c.relname NOT IN ('objects', 'events', 'sessions', 'credential_access_log', '_migrations')
	LOOP
		SET LOCAL lock_timeout = '5s';
		EXECUTE format('DROP POLICY IF EXISTS runtime_interim_all ON public.%I', r.tablename);
		EXECUTE format(
			'CREATE POLICY runtime_interim_all ON public.%I AS PERMISSIVE FOR ALL TO maskin_runtime USING (true) WITH CHECK (true)',
			r.tablename);
		COMMIT;
	END LOOP;
END $$;
--> statement-breakpoint
CALL disable_runtime_workspace_policies();
--> statement-breakpoint
DROP PROCEDURE disable_runtime_workspace_policies();
