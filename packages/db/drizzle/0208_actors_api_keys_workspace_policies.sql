-- Database-level tenant isolation, step 2, review fix (bet 9be40592, task d7188c50).
--
-- 0207 left actors and api_keys on the allow-all runtime_unscoped policy as "person" tables. They
-- are not only people: an agent is an actor, and its row carries a system prompt, tools, memory
-- and model settings, and its keys live in api_keys. On the runtime login, workspace A could read
-- and change workspace B's agents. This puts a workspace policy on both:
--
--   actors    visible to the runtime login only when the actor is a member of the workspace in
--             app.workspace_id (through workspace_members, which has its own policy, so this
--             nests), or when the row was created in the current transaction. The second
--             condition is for the insert path: a new actor is written before its membership row
--             (the membership has a foreign key to it), and INSERT ... RETURNING needs the new
--             row to be visible. created_at defaults to now(), which is the transaction's start
--             time, so only a row inserted in this transaction matches.
--   api_keys  visible when its actor is visible (through actors, which nests).
--
-- The new CI guard (tenant-isolation-tables.test.ts) also found two tables left on allow-all that
-- point at workspaces, so they get a policy too:
--
--   slack_user_links     visible when its actor is visible (it names a default workspace).
--   support_relay_pairs  visible to either workspace it pairs: customer or internal.
--
-- Auth reads these tables on the owner login before any workspace is known, so it is not
-- affected. Routes with no workspace header stay on the owner login (OWNER_ROUTES).
--
-- Locking: each table is changed in its own transaction with a 5s lock_timeout, like 0207. Safe to
-- run twice. Nothing rewrites rows or builds an index.
--
-- Down: drizzle/down/0208_actors_api_keys_workspace_policies_down.sql.
CREATE OR REPLACE PROCEDURE enable_actors_api_keys_policies()
LANGUAGE plpgsql AS $$
BEGIN
	SET LOCAL lock_timeout = '5s';
	ALTER TABLE public.actors ENABLE ROW LEVEL SECURITY;
	DROP POLICY IF EXISTS runtime_unscoped ON public.actors;
	DROP POLICY IF EXISTS workspace_isolation ON public.actors;
	CREATE POLICY workspace_isolation ON public.actors AS PERMISSIVE FOR ALL TO maskin_runtime
		USING (
			EXISTS (
				SELECT 1 FROM public.workspace_members m
				WHERE m.actor_id = actors.id
					AND m.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
			)
			OR actors.created_at = now()
		)
		WITH CHECK (
			EXISTS (
				SELECT 1 FROM public.workspace_members m
				WHERE m.actor_id = actors.id
					AND m.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
			)
			OR actors.created_at = now()
		);
	COMMIT;

	SET LOCAL lock_timeout = '5s';
	ALTER TABLE public.api_keys ENABLE ROW LEVEL SECURITY;
	DROP POLICY IF EXISTS runtime_unscoped ON public.api_keys;
	DROP POLICY IF EXISTS workspace_isolation ON public.api_keys;
	CREATE POLICY workspace_isolation ON public.api_keys AS PERMISSIVE FOR ALL TO maskin_runtime
		USING (EXISTS (SELECT 1 FROM public.actors a WHERE a.id = api_keys.actor_id))
		WITH CHECK (EXISTS (SELECT 1 FROM public.actors a WHERE a.id = api_keys.actor_id));
	COMMIT;

	SET LOCAL lock_timeout = '5s';
	ALTER TABLE public.slack_user_links ENABLE ROW LEVEL SECURITY;
	DROP POLICY IF EXISTS runtime_unscoped ON public.slack_user_links;
	DROP POLICY IF EXISTS workspace_isolation ON public.slack_user_links;
	CREATE POLICY workspace_isolation ON public.slack_user_links AS PERMISSIVE FOR ALL TO maskin_runtime
		USING (EXISTS (SELECT 1 FROM public.actors a WHERE a.id = slack_user_links.actor_id))
		WITH CHECK (EXISTS (SELECT 1 FROM public.actors a WHERE a.id = slack_user_links.actor_id));
	COMMIT;

	SET LOCAL lock_timeout = '5s';
	ALTER TABLE public.support_relay_pairs ENABLE ROW LEVEL SECURITY;
	DROP POLICY IF EXISTS runtime_unscoped ON public.support_relay_pairs;
	DROP POLICY IF EXISTS workspace_isolation ON public.support_relay_pairs;
	CREATE POLICY workspace_isolation ON public.support_relay_pairs AS PERMISSIVE FOR ALL TO maskin_runtime
		USING (
			customer_workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
			OR internal_workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
		)
		WITH CHECK (
			customer_workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
			OR internal_workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
		);
	COMMIT;
END $$;
--> statement-breakpoint
CALL enable_actors_api_keys_policies();
--> statement-breakpoint
DROP PROCEDURE enable_actors_api_keys_policies();
