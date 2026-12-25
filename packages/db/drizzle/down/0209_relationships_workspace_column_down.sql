-- Rollback for 0209_relationships_workspace_column.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Run the downs of 0212, 0211 and 0210 first. Removes the trigger, the two functions and the
-- column. The workspace of each edge is lost, and can be filled again by running 0209 to 0212.
DROP TRIGGER IF EXISTS relationships_set_workspace ON public.relationships;
--> statement-breakpoint
ALTER TABLE public.relationships DROP COLUMN IF EXISTS workspace_id;
--> statement-breakpoint
DROP FUNCTION IF EXISTS public.relationships_set_workspace();
--> statement-breakpoint
DROP FUNCTION IF EXISTS public.relationship_endpoint_workspace(uuid);
