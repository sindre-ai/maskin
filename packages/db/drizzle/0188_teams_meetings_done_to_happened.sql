-- The Microsoft Teams transcript sync used to save its meetings with status
-- 'done', which is not a valid meeting status here (scheduled, happened,
-- processed, cancelled, archived), so no trigger could match them. The sync now
-- writes 'happened' (it stores a transcript and runs no analysis); this moves
-- the rows it already saved.
--
-- Narrow on purpose: only rows whose metadata.source is 'microsoft-teams'.
-- Meetings from other sources are left alone.
--
-- Data only, no schema change. Idempotent: reruns update zero rows because the
-- WHERE clause requires status='done', which the first run flips to 'happened'.

DO $$
DECLARE
	moved_ids uuid[];
	moved_count int;
BEGIN
	WITH updated AS (
		UPDATE objects
		SET status = 'happened',
			updated_at = now()
		WHERE type = 'meeting'
			AND status = 'done'
			AND metadata->>'source' = 'microsoft-teams'
		RETURNING id
	)
	SELECT coalesce(array_agg(id ORDER BY id), '{}'::uuid[]) INTO moved_ids FROM updated;

	moved_count := coalesce(array_length(moved_ids, 1), 0);
	RAISE NOTICE 'migration 0188: moved % Teams meeting(s) from done to happened', moved_count;
	IF moved_count > 0 THEN
		RAISE NOTICE 'migration 0188: sample ids (up to 20) — %',
			moved_ids[1:least(moved_count, 20)];
	END IF;
END $$;
