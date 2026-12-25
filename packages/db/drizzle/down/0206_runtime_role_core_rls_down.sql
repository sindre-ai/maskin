-- Rollback for 0206_runtime_role_core_rls.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Drops the three policies everywhere they were created, takes FORCE off the
-- core tables (row security itself stays on, as 0111 left it), then removes the
-- runtime role. Stop every connection that logs in as maskin_runtime first, or
-- DROP ROLE fails. No rows, columns or owner grants change.
CREATE OR REPLACE PROCEDURE disable_runtime_rls_core_tables()
LANGUAGE plpgsql AS $$
DECLARE
	r record;
BEGIN
	FOR r IN
		SELECT schemaname, tablename, policyname FROM pg_policies
		WHERE schemaname = 'public'
			AND policyname IN ('workspace_isolation', 'system_access', 'runtime_interim_all')
	LOOP
		SET LOCAL lock_timeout = '5s';
		EXECUTE format('DROP POLICY %I ON %I.%I', r.policyname, r.schemaname, r.tablename);
		COMMIT;
	END LOOP;
	FOR r IN SELECT unnest(ARRAY['objects', 'events', 'sessions']) AS tablename LOOP
		SET LOCAL lock_timeout = '5s';
		EXECUTE format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY', r.tablename);
		COMMIT;
	END LOOP;
END $$;
--> statement-breakpoint
CALL disable_runtime_rls_core_tables();
--> statement-breakpoint
DROP PROCEDURE disable_runtime_rls_core_tables();
--> statement-breakpoint
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maskin_runtime') THEN
		DROP OWNED BY maskin_runtime;
		DROP ROLE maskin_runtime;
	END IF;
END
$$;
