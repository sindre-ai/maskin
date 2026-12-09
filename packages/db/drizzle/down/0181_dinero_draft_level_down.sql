-- Rollback for 0181. Draft goes back to read_write only where booking was off (the old meaning:
-- drafts only), so rolling the code back never lets a Draft agent book. Where booking is on,
-- read_write would book, so a draft there goes back to read.
--
-- Lives under drizzle/down/ so the forward runner never sees it. Run it before the down
-- migration that removes draft from the two access checks.

UPDATE "agent_grants" AS g
	SET "access" = CASE
			WHEN (i."config" -> 'dinero_booking') IS DISTINCT FROM 'true'::jsonb THEN 'read_write'
			ELSE 'read'
		END,
		"updated_at" = now()
	FROM "integrations" AS i
	WHERE g."integration_id" = i."id"
		AND i."provider" = 'dinero'
		AND g."access" = 'draft';
--> statement-breakpoint
UPDATE "integrations"
	SET "default_agent_access" = CASE
			WHEN ("config" -> 'dinero_booking') IS DISTINCT FROM 'true'::jsonb THEN 'read_write'
			ELSE 'read'
		END
	WHERE "provider" = 'dinero'
		AND "default_agent_access" = 'draft';
