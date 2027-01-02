-- Database-level tenant isolation, review fix (bet 9be40592, task 6a2f0444).
--
-- 0208 put actors behind a workspace policy: the runtime login sees an actor only while it is a
-- member of the workspace in app.workspace_id. A support chat relay actor (migration 0181) is a
-- hidden, human-type actor with no email, no key and no membership row. It is marked by
-- actors.metadata.support_relay.workspace_id and exists once per workspace. With only the 0208
-- policy, chat lists and participant lists on the runtime login cannot see it, and the messages it
-- authors drop out of the list.
--
-- This adds one policy, read side only:
--
--   actors_support_relay_read  FOR SELECT, visible when the relay marker names the workspace in
--                              app.workspace_id. Never "any actor with a marker": the marker's
--                              workspace id must equal the current workspace. Fails closed when
--                              the setting is unset.
--
-- It is a separate SELECT policy, not a change to workspace_isolation, so it adds no insert,
-- update or delete right: those commands still go through workspace_isolation alone.
--
-- Locking: one transaction with a 5s lock_timeout; creating a policy takes a brief lock on actors
-- and rewrites nothing. Safe to run twice.
--
-- Down: drizzle/down/0213_actors_support_relay_read_policy_down.sql.
CREATE OR REPLACE PROCEDURE add_actors_support_relay_read_policy()
LANGUAGE plpgsql AS $$
BEGIN
	SET LOCAL lock_timeout = '5s';
	DROP POLICY IF EXISTS actors_support_relay_read ON public.actors;
	CREATE POLICY actors_support_relay_read ON public.actors AS PERMISSIVE FOR SELECT TO maskin_runtime
		USING (
			((metadata -> 'support_relay') ->> 'workspace_id')
				= nullif(current_setting('app.workspace_id', true), '')
		);
	COMMIT;
END $$;
--> statement-breakpoint
CALL add_actors_support_relay_read_policy();
--> statement-breakpoint
DROP PROCEDURE add_actors_support_relay_read_policy();
