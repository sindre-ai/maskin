-- Dinero: the hidden booking switch becomes the Draft and Full levels.
--
-- Until now a Dinero agent on Read & write could only save drafts, unless the owner had switched
-- booking on in the integration's config (dinero_booking). Read & write is now shown as Full and
-- Full books, so left alone every Dinero agent would start booking the day this ships (the trap
-- migration 0100 fell into). So, in the same release as the Draft level:
--   - agent_grants rows on Dinero with read_write and booking not on become draft;
--   - a Dinero integration whose default_agent_access is read_write with booking not on becomes draft;
--   - rows where booking is on stay read_write (Full): that is what the owner switched on.
-- The CFO agent's Dinero row ends on Draft with no manual step. Nothing opens. Draft is narrower
-- than the old booking-off Read & write: it keeps read, save a purchase voucher, upload a receipt
-- and a group voucher with book false. The other tools a booking-off agent could call before
-- (create_invoice, create_sales_credit_note, contact and product writes, attach_file_to_voucher_card,
-- update_purchase_voucher_draft and the draft deletes) are now Full. No calls to them showed in the
-- 30 days before this change.
--
-- config.dinero_booking is left in place on purpose. Nothing reads it any more, and the down
-- migration needs it to tell a draft that was booking-off from one chosen after booking was on.
-- Needs 0180 (the draft level in the two access checks) to have run.
-- Down: drizzle/down/0181_dinero_draft_level_down.sql.

UPDATE "agent_grants" AS g
	SET "access" = 'draft', "updated_at" = now()
	FROM "integrations" AS i
	WHERE g."integration_id" = i."id"
		AND i."provider" = 'dinero'
		AND g."access" = 'read_write'
		AND (i."config" -> 'dinero_booking') IS DISTINCT FROM 'true'::jsonb;
--> statement-breakpoint
UPDATE "integrations"
	SET "default_agent_access" = 'draft'
	WHERE "provider" = 'dinero'
		AND "default_agent_access" = 'read_write'
		AND ("config" -> 'dinero_booking') IS DISTINCT FROM 'true'::jsonb;
