-- Database-level tenant isolation, step 3 (bet 9be40592, task e04fb7cb), part 1 of 4.
--
-- relationships (edges between objects, files, conversations and sessions) is the one table that
-- holds workspace data and has no workspace_id column, so the database cannot keep one
-- workspace's edges from another's. This adds the column. Parts 2 to 4 (0210 index, 0211 backfill,
-- 0212 not null and policy) follow MIGRATIONS.md: add nullable, backfill in chunks, then tighten.
--
-- What this file does:
--   1. ADD COLUMN workspace_id uuid, nullable, no default (a metadata-only change, no rewrite).
--      No foreign key: edges have none by design, and workspace deletion removes them by hand
--      (lib/workspace-purge.ts), the same as webhook_deliveries and linkedin_actions.
--   2. relationship_endpoint_workspace(id): the workspace of an object, file, conversation or
--      session. SECURITY DEFINER so it sees every workspace, which the runtime login cannot.
--   3. A BEFORE INSERT trigger that fills workspace_id from the ends when the writer left it
--      empty (22 call sites write edges, and none of them has to change), and refuses an edge
--      whose ends belong to a workspace other than the one set, or whose ends belong to none.
--      An end that cannot be found (deleted, or not written yet) is not held against the edge.
--
-- The trigger goes in first, so no empty row can be written while the backfill (0211) runs.
-- It does not fire on UPDATE of workspace_id, so the backfill does not pay for it.
--
-- Locking: ADD COLUMN and CREATE TRIGGER take short table locks. 5s lock_timeout, so a busy table
-- makes this fail fast and a re-run finishes. Safe to run twice.
--
-- Down: drizzle/down/0209_relationships_workspace_column_down.sql.
CREATE OR REPLACE FUNCTION public.relationship_endpoint_workspace(endpoint uuid)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
	SELECT workspace_id FROM objects WHERE id = endpoint
	UNION ALL
	SELECT workspace_id FROM files WHERE id = endpoint
	UNION ALL
	SELECT workspace_id FROM conversations WHERE id = endpoint
	UNION ALL
	SELECT workspace_id FROM sessions WHERE id = endpoint
	LIMIT 1
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.relationships_set_workspace()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
	source_ws uuid := public.relationship_endpoint_workspace(NEW.source_id);
	target_ws uuid := public.relationship_endpoint_workspace(NEW.target_id);
BEGIN
	IF NEW.workspace_id IS NULL THEN
		NEW.workspace_id := COALESCE(source_ws, target_ws);
	END IF;
	IF NEW.workspace_id IS NULL THEN
		RAISE EXCEPTION 'relationships: neither end of the link belongs to a workspace'
			USING ERRCODE = 'check_violation';
	END IF;
	IF (source_ws IS NOT NULL AND source_ws <> NEW.workspace_id)
		OR (target_ws IS NOT NULL AND target_ws <> NEW.workspace_id) THEN
		RAISE EXCEPTION 'relationships: a link cannot join objects of different workspaces'
			USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.relationship_endpoint_workspace(uuid) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.relationships_set_workspace() FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE PROCEDURE add_relationships_workspace_column()
LANGUAGE plpgsql AS $$
BEGIN
	SET LOCAL lock_timeout = '5s';
	ALTER TABLE public.relationships ADD COLUMN IF NOT EXISTS workspace_id uuid;
	COMMIT;

	SET LOCAL lock_timeout = '5s';
	DROP TRIGGER IF EXISTS relationships_set_workspace ON public.relationships;
	CREATE TRIGGER relationships_set_workspace
		BEFORE INSERT OR UPDATE OF source_id, target_id ON public.relationships
		FOR EACH ROW EXECUTE FUNCTION public.relationships_set_workspace();
	COMMIT;
END $$;
--> statement-breakpoint
CALL add_relationships_workspace_column();
--> statement-breakpoint
DROP PROCEDURE add_relationships_workspace_column();
