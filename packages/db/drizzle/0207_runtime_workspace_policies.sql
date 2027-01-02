-- Database-level tenant isolation, step 2 (bet 9be40592, task d7188c50).
--
-- 0206 gave the runtime login maskin_runtime a real workspace policy on three core tables and an
-- allow-all stand-in (runtime_interim_all) on every other table. This replaces each stand-in:
--
--   1. Every table with a workspace_id column gets workspace_isolation: the runtime login only
--      sees and writes rows whose workspace_id equals the transaction-local setting
--      app.workspace_id. An empty or missing setting matches nothing (fails closed).
--   2. workspaces itself is keyed on its own id.
--   3. Child tables with no workspace column of their own (messages, session_logs, ...) get
--      workspace_isolation through their parent: the row is visible only if its parent row is
--      (the parent has its own policy, so this nests). The list is below.
--   4. Every table left over has no workspace data of its own (a person, a global lookup, a
--      system record). It keeps an allow-all runtime_unscoped policy, and is named with the reason
--      in docs/runbooks/tenant-isolation-tables.md. A CI test fails when a table is in neither
--      group.
--
-- FORCE ROW LEVEL SECURITY is not added: no system path needs it. The owner login owns these
-- tables and keeps skipping their policies, as it does today.
--
-- Locking: CREATE POLICY and ENABLE take ACCESS EXCLUSIVE, so each table is changed in its own
-- transaction with a 5s lock_timeout, like 0111 and 0206. If a table is busy the migration fails
-- fast and a re-run finishes the rest; every statement here is safe to run twice. Nothing here
-- rewrites rows or builds an index.
--
-- Down: drizzle/down/0207_runtime_workspace_policies_down.sql.
CREATE OR REPLACE PROCEDURE enable_runtime_workspace_policies()
LANGUAGE plpgsql AS $$
DECLARE
	tbl text;
	-- child table : column that points at its parent : parent table (the parent has a policy)
	child_links text[] := ARRAY[
		'messages:conversation_id:conversations',
		'conversation_participants:conversation_id:conversations',
		'conversation_pending_turns:conversation_id:conversations',
		'message_reactions:message_id:messages',
		'message_thread_reads:root_message_id:messages',
		'session_logs:session_id:sessions',
		'session_dispatch_attempts:session_id:sessions',
		'file_comments:file_id:files',
		'file_proposal_changes:proposal_id:file_proposals',
		'loop_active_days:installed_loop_id:installed_loops',
		'trigger_cooldowns:trigger_id:triggers',
		'trigger_dispatches:trigger_id:triggers',
		'receipt_intake_keys:intake_id:receipt_intakes',
		'agent_skills:workspace_skill_id:workspace_skills',
		'oauth_authorization_codes:grant_id:oauth_grants',
		'oauth_tokens:grant_id:oauth_grants',
		'comment_responder_claims:source_comment_event_id:events'
	];
	link text;
	parts text[];
	-- 0206 owns these three, and the keychain log has its own two policies and no runtime grant.
	done_tables text[] := ARRAY['objects', 'events', 'sessions', 'credential_access_log', '_migrations'];
	scoped text[];
BEGIN
	SELECT array_agg(c.relname ORDER BY c.relname) INTO scoped
	FROM pg_class c
	JOIN pg_namespace n ON n.oid = c.relnamespace
	JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'workspace_id' AND NOT a.attisdropped
	WHERE n.nspname = 'public'
		AND c.relkind IN ('r', 'p')
		AND NOT (c.relname = ANY(done_tables));

	FOREACH tbl IN ARRAY COALESCE(scoped, ARRAY[]::text[]) LOOP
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

	SET LOCAL lock_timeout = '5s';
	ALTER TABLE public.workspaces ENABLE ROW LEVEL SECURITY;
	DROP POLICY IF EXISTS runtime_interim_all ON public.workspaces;
	DROP POLICY IF EXISTS workspace_isolation ON public.workspaces;
	CREATE POLICY workspace_isolation ON public.workspaces AS PERMISSIVE FOR ALL TO maskin_runtime
		USING (id = nullif(current_setting('app.workspace_id', true), '')::uuid)
		WITH CHECK (id = nullif(current_setting('app.workspace_id', true), '')::uuid);
	COMMIT;

	FOREACH link IN ARRAY child_links LOOP
		parts := string_to_array(link, ':');
		SET LOCAL lock_timeout = '5s';
		EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', parts[1]);
		EXECUTE format('DROP POLICY IF EXISTS runtime_interim_all ON public.%I', parts[1]);
		EXECUTE format('DROP POLICY IF EXISTS workspace_isolation ON public.%I', parts[1]);
		EXECUTE format(
			'CREATE POLICY workspace_isolation ON public.%I AS PERMISSIVE FOR ALL TO maskin_runtime '
			|| 'USING (EXISTS (SELECT 1 FROM public.%I p WHERE p.id = %I.%I)) '
			|| 'WITH CHECK (EXISTS (SELECT 1 FROM public.%I p WHERE p.id = %I.%I))',
			parts[1], parts[3], parts[1], parts[2], parts[3], parts[1], parts[2]);
		COMMIT;
	END LOOP;

	-- What is left has no workspace data of its own (see the decision table in the runbook).
	FOR tbl IN
		SELECT c.relname
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		JOIN pg_policy p ON p.polrelid = c.oid AND p.polname = 'runtime_interim_all'
		WHERE n.nspname = 'public'
		ORDER BY c.relname
	LOOP
		SET LOCAL lock_timeout = '5s';
		EXECUTE format('DROP POLICY IF EXISTS runtime_interim_all ON public.%I', tbl);
		EXECUTE format('DROP POLICY IF EXISTS runtime_unscoped ON public.%I', tbl);
		EXECUTE format(
			'CREATE POLICY runtime_unscoped ON public.%I AS PERMISSIVE FOR ALL TO maskin_runtime USING (true) WITH CHECK (true)',
			tbl);
		COMMIT;
	END LOOP;
END $$;
--> statement-breakpoint
CALL enable_runtime_workspace_policies();
--> statement-breakpoint
DROP PROCEDURE enable_runtime_workspace_policies();
