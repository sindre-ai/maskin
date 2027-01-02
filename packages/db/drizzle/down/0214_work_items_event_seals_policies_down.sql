-- Rollback for 0214_work_items_event_seals_policies.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Drops the three workspace policies. work_items and work_item_claims go back to row security on
-- with no policy (the state main shipped them in); event_seals goes back to row security off.
CREATE OR REPLACE PROCEDURE disable_work_items_event_seals_policies()
LANGUAGE plpgsql AS $$
BEGIN
	SET LOCAL lock_timeout = '5s';
	DROP POLICY IF EXISTS workspace_isolation ON public.work_items;
	COMMIT;

	SET LOCAL lock_timeout = '5s';
	DROP POLICY IF EXISTS workspace_isolation ON public.work_item_claims;
	COMMIT;

	SET LOCAL lock_timeout = '5s';
	DROP POLICY IF EXISTS workspace_isolation ON public.event_seals;
	ALTER TABLE public.event_seals DISABLE ROW LEVEL SECURITY;
	COMMIT;
END $$;
--> statement-breakpoint
CALL disable_work_items_event_seals_policies();
--> statement-breakpoint
DROP PROCEDURE disable_work_items_event_seals_policies();
