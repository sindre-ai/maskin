-- Database-level tenant isolation, step 3 (bet 9be40592, task e04fb7cb), part 4 of 4.
--
--   1. Edges that no workspace can be found for (both ends gone, no creation event) are copied
--      to relationships_orphaned and removed from relationships. No workspace could ever have
--      listed them, and the copy keeps every column, so nothing is lost. The table is for the
--      owner login only: the runtime login has no grant.
--   2. workspace_id becomes NOT NULL. A validated CHECK comes first, so SET NOT NULL does not
--      scan the table under a heavy lock (MIGRATIONS.md Rule 3).
--   3. relationships gets workspace_isolation (workspace_id equals app.workspace_id, fails closed
--      when unset) in place of the allow-all runtime_unscoped stand-in from 0207.
--
-- Locking: each step is its own transaction with a 5s lock_timeout. VALIDATE CONSTRAINT only
-- takes a lock that lets writes continue. Safe to run twice.
--
-- Down: drizzle/down/0212_relationships_workspace_policy_down.sql.
CREATE TABLE IF NOT EXISTS public.relationships_orphaned AS
	SELECT id, source_type, source_id, target_type, target_id, type, metadata, created_by, created_at, ended_at,
		now() AS archived_at
	FROM public.relationships WHERE false;
--> statement-breakpoint
REVOKE ALL ON public.relationships_orphaned FROM PUBLIC;
--> statement-breakpoint
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'maskin_runtime') THEN
		REVOKE ALL ON public.relationships_orphaned FROM maskin_runtime;
	END IF;
END $$;
--> statement-breakpoint
ALTER TABLE public.relationships_orphaned ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE OR REPLACE PROCEDURE finish_relationships_workspace()
LANGUAGE plpgsql AS $$
BEGIN
	SET LOCAL lock_timeout = '5s';
	WITH moved AS (
		DELETE FROM public.relationships WHERE workspace_id IS NULL
		RETURNING id, source_type, source_id, target_type, target_id, type, metadata, created_by, created_at, ended_at
	)
	INSERT INTO public.relationships_orphaned
	SELECT m.*, now() FROM moved m;
	COMMIT;

	SET LOCAL lock_timeout = '5s';
	ALTER TABLE public.relationships DROP CONSTRAINT IF EXISTS relationships_workspace_id_not_null;
	ALTER TABLE public.relationships
		ADD CONSTRAINT relationships_workspace_id_not_null CHECK (workspace_id IS NOT NULL) NOT VALID;
	COMMIT;

	SET LOCAL lock_timeout = '5s';
	ALTER TABLE public.relationships VALIDATE CONSTRAINT relationships_workspace_id_not_null;
	COMMIT;

	SET LOCAL lock_timeout = '5s';
	ALTER TABLE public.relationships ALTER COLUMN workspace_id SET NOT NULL;
	ALTER TABLE public.relationships DROP CONSTRAINT relationships_workspace_id_not_null;
	COMMIT;

	SET LOCAL lock_timeout = '5s';
	ALTER TABLE public.relationships ENABLE ROW LEVEL SECURITY;
	DROP POLICY IF EXISTS runtime_unscoped ON public.relationships;
	DROP POLICY IF EXISTS workspace_isolation ON public.relationships;
	CREATE POLICY workspace_isolation ON public.relationships AS PERMISSIVE FOR ALL TO maskin_runtime
		USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
		WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
	COMMIT;
END $$;
--> statement-breakpoint
CALL finish_relationships_workspace();
--> statement-breakpoint
DROP PROCEDURE finish_relationships_workspace();
