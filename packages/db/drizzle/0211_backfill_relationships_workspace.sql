-- Database-level tenant isolation, step 3 (bet 9be40592, task e04fb7cb), part 3 of 4.
--
-- Fills relationships.workspace_id for every row written before 0209, in chunks of 5,000 rows,
-- each chunk its own transaction (MIGRATIONS.md Rule 2), so live writes never queue behind it.
-- The workspace is the one of the source end; when that end is gone, the target end; when both
-- are gone, the workspace on the event that recorded the edge's creation. Rows that none of these
-- can place stay empty, and 0212 sets them aside.
--
-- The loop walks the table by id, so a row that cannot be placed does not stall it, and a re-run
-- (or a restart after a failure) only visits rows that are still empty. An edge that joins two
-- workspaces gets the workspace of its source end.
--
-- Down: nothing to undo; drizzle/down/0211_backfill_relationships_workspace_down.sql explains.
CREATE OR REPLACE PROCEDURE backfill_relationships_workspace()
LANGUAGE plpgsql AS $$
DECLARE
	last_id uuid := '00000000-0000-0000-0000-000000000000';
	batch uuid[];
BEGIN
	LOOP
		SELECT array_agg(id ORDER BY id) INTO batch FROM (
			SELECT id FROM public.relationships
			WHERE workspace_id IS NULL AND id > last_id
			ORDER BY id
			LIMIT 5000
		) s;
		EXIT WHEN batch IS NULL;

		UPDATE public.relationships r
		SET workspace_id = COALESCE(
			public.relationship_endpoint_workspace(r.source_id),
			public.relationship_endpoint_workspace(r.target_id),
			(SELECT e.workspace_id FROM public.events e
				WHERE e.entity_type = 'relationship' AND e.entity_id = r.id LIMIT 1)
		)
		WHERE r.id = ANY(batch) AND r.workspace_id IS NULL;

		last_id := batch[array_length(batch, 1)];
		COMMIT;
	END LOOP;
END $$;
--> statement-breakpoint
CALL backfill_relationships_workspace();
--> statement-breakpoint
DROP PROCEDURE backfill_relationships_workspace();
