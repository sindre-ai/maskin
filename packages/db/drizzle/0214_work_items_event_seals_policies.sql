-- Database-level tenant isolation, step 3 (bet 9be40592), tables added by main after the bet branched.
--
-- 0207_work_items.sql (work_items, work_item_claims) and 0209_event_seals.sql (event_seals) sort
-- after 0207_runtime_workspace_policies.sql, so the policy sweep in that migration never saw them:
--
--   work_items, work_item_claims  row security on, no policy: the runtime login saw nothing and
--                                 could not write, so work items broke once the login was live.
--   event_seals                   row security off and no policy, with SELECT granted to the runtime
--                                 login by the default privileges of 0206: another workspace's
--                                 seals were readable.
--
-- Each table gets workspace_isolation, the same policy 0207 puts on every table with a workspace_id
-- column: rows visible and writable only when workspace_id equals app.workspace_id; an empty or
-- missing setting matches nothing.
--
-- System writers: the seal job (jobs/event-seals.ts), the work service run by the session
-- lifecycle and the self-heal job, and the workspace purge all use the owner connection built at
-- boot, which owns these tables and skips their policies. The append-only trigger on event_seals
-- fires for every login and is unchanged. Request routes that read work items (routes/work.ts,
-- routes/history-export.ts) run on the scoped transaction and see only the current workspace.
--
-- Locking: each table is changed in its own transaction with a 5s lock_timeout, like 0207. Safe to
-- run twice. Nothing rewrites rows or builds an index. FORCE is not set: no system path needs it.
--
-- Down: drizzle/down/0214_work_items_event_seals_policies_down.sql.
CREATE OR REPLACE PROCEDURE enable_work_items_event_seals_policies()
LANGUAGE plpgsql AS $$
DECLARE
	tbl text;
BEGIN
	FOREACH tbl IN ARRAY ARRAY['work_items', 'work_item_claims', 'event_seals'] LOOP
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
CALL enable_work_items_event_seals_policies();
--> statement-breakpoint
DROP PROCEDURE enable_work_items_event_seals_policies();
