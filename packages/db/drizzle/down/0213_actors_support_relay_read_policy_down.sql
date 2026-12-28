-- Rollback for 0213_actors_support_relay_read_policy.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Removes the read policy: the runtime login is back to seeing an actor only while it is a member
-- of the current workspace (0208). No rows or columns change.
CREATE OR REPLACE PROCEDURE remove_actors_support_relay_read_policy()
LANGUAGE plpgsql AS $$
BEGIN
	SET LOCAL lock_timeout = '5s';
	DROP POLICY IF EXISTS actors_support_relay_read ON public.actors;
	COMMIT;
END $$;
--> statement-breakpoint
CALL remove_actors_support_relay_read_policy();
--> statement-breakpoint
DROP PROCEDURE remove_actors_support_relay_read_policy();
