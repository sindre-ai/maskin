-- Rollback for 0212_relationships_workspace_policy.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Puts the 0207 state back: relationships gets the allow-all runtime_unscoped policy and the
-- column may be empty again. relationships_orphaned and the edges in it are kept; put them back
-- with an INSERT ... SELECT if they are wanted.
CREATE OR REPLACE PROCEDURE unfinish_relationships_workspace()
LANGUAGE plpgsql AS $$
BEGIN
	SET LOCAL lock_timeout = '5s';
	DROP POLICY IF EXISTS workspace_isolation ON public.relationships;
	DROP POLICY IF EXISTS runtime_unscoped ON public.relationships;
	CREATE POLICY runtime_unscoped ON public.relationships AS PERMISSIVE FOR ALL TO maskin_runtime
		USING (true) WITH CHECK (true);
	COMMIT;

	SET LOCAL lock_timeout = '5s';
	ALTER TABLE public.relationships ALTER COLUMN workspace_id DROP NOT NULL;
	COMMIT;
END $$;
--> statement-breakpoint
CALL unfinish_relationships_workspace();
--> statement-breakpoint
DROP PROCEDURE unfinish_relationships_workspace();
