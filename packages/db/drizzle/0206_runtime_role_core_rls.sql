-- Database-level tenant isolation, step 1 (bet 9be40592, task 259ae43c).
--
-- Migration 0111 turned row security on for every table but added no workspace
-- policies, and the app logs in as the table owner, which skips it. This
-- migration adds the two things that make it real, on three core tables only
-- (objects, events, sessions). Every other table is task 2.
--
--   1. A runtime login, maskin_runtime: no superuser, no CREATEDB/CREATEROLE,
--      no BYPASSRLS, owns nothing, cannot run DDL. It is created with no
--      password; whoever deploys it sets one out of band (ALTER ROLE ...
--      PASSWORD) and points RUNTIME_DATABASE_URL at it. The owner login stays
--      for migrations and for the named system paths in
--      docs/runbooks/tenant-isolation.md.
--   2. On objects, events and sessions: FORCE ROW LEVEL SECURITY, a policy for
--      maskin_runtime that only admits rows whose workspace_id equals the
--      transaction-local setting app.workspace_id, and a policy that keeps the
--      owner login unrestricted (so FORCE cannot lock out migrations or system
--      paths when the owner has no BYPASSRLS). With no setting, or a setting
--      that is empty, the runtime policy matches nothing: it fails closed.
--
-- Interim, until task 2: every other RLS-enabled table gets a runtime_interim_all
-- policy for maskin_runtime that allows everything, because 0111 left those
-- tables with no policy at all and a non-owner role would otherwise see zero rows
-- everywhere. Task 2 replaces each of them with a workspace policy or a
-- decision-table entry. credential_access_log and _migrations get no grant for
-- the runtime role: the keychain keeps writing through maskin_keychain_app, and
-- maskin_runtime may SET ROLE to it (NOINHERIT, so it does not pick up its rights).
--
-- Locking: ENABLE and FORCE take ACCESS EXCLUSIVE, so each core table is altered
-- in its own transaction with a 5s lock_timeout, like 0111. If a table is busy
-- the migration fails fast and a re-run finishes the rest; every statement here
-- is safe to run twice.
--
-- Down: drizzle/down/0206_runtime_role_core_rls_down.sql.
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maskin_runtime') THEN
		CREATE ROLE maskin_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
	END IF;
END
$$;
--> statement-breakpoint
GRANT maskin_keychain_app TO maskin_runtime;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO maskin_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO maskin_runtime;
--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO maskin_runtime;
--> statement-breakpoint
REVOKE ALL ON "credential_access_log" FROM maskin_runtime;
--> statement-breakpoint
REVOKE ALL ON SEQUENCE "credential_access_log_id_seq" FROM maskin_runtime;
--> statement-breakpoint
REVOKE ALL ON "_migrations" FROM maskin_runtime;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO maskin_runtime;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO maskin_runtime;
--> statement-breakpoint
CREATE OR REPLACE PROCEDURE enable_runtime_rls_core_tables()
LANGUAGE plpgsql AS $$
DECLARE
	tbl text;
	core_tables text[] := ARRAY['objects', 'events', 'sessions'];
	skipped_tables text[] := ARRAY['credential_access_log', '_migrations'];
	other_tables text[];
	owner_role text := current_user;
BEGIN
	FOREACH tbl IN ARRAY core_tables LOOP
		SET LOCAL lock_timeout = '5s';
		EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
		EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
		EXECUTE format('DROP POLICY IF EXISTS workspace_isolation ON public.%I', tbl);
		EXECUTE format(
			'CREATE POLICY workspace_isolation ON public.%I AS PERMISSIVE FOR ALL TO maskin_runtime '
			|| 'USING (workspace_id = nullif(current_setting(''app.workspace_id'', true), '''')::uuid) '
			|| 'WITH CHECK (workspace_id = nullif(current_setting(''app.workspace_id'', true), '''')::uuid)',
			tbl);
		EXECUTE format('DROP POLICY IF EXISTS system_access ON public.%I', tbl);
		EXECUTE format(
			'CREATE POLICY system_access ON public.%I AS PERMISSIVE FOR ALL TO %I USING (true) WITH CHECK (true)',
			tbl, owner_role);
		COMMIT;
	END LOOP;

	SELECT array_agg(c.relname ORDER BY c.relname) INTO other_tables
	FROM pg_class c
	JOIN pg_namespace n ON n.oid = c.relnamespace
	WHERE n.nspname = 'public'
		AND c.relkind IN ('r', 'p')
		AND c.relrowsecurity
		AND NOT (c.relname = ANY(core_tables))
		AND NOT (c.relname = ANY(skipped_tables));

	FOREACH tbl IN ARRAY COALESCE(other_tables, ARRAY[]::text[]) LOOP
		SET LOCAL lock_timeout = '5s';
		EXECUTE format('DROP POLICY IF EXISTS runtime_interim_all ON public.%I', tbl);
		EXECUTE format(
			'CREATE POLICY runtime_interim_all ON public.%I AS PERMISSIVE FOR ALL TO maskin_runtime USING (true) WITH CHECK (true)',
			tbl);
		COMMIT;
	END LOOP;
END $$;
--> statement-breakpoint
CALL enable_runtime_rls_core_tables();
--> statement-breakpoint
DROP PROCEDURE enable_runtime_rls_core_tables();
