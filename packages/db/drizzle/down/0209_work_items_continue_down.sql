-- Rollback for 0209_work_items_continue.sql. Items written with cause continue are moved to
-- handoff first, because the old check does not know the value. Nothing else is lost: the
-- fingerprint is a working field.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

UPDATE "work_items" SET "cause" = 'handoff' WHERE "cause" = 'continue';
--> statement-breakpoint
ALTER TABLE "work_items" DROP CONSTRAINT IF EXISTS "work_items_cause_check";
--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_cause_check" CHECK ("cause" IN
	('trigger_event', 'trigger_cron', 'trigger_reminder', 'mention', 'human_comment',
	 'human_gate', 'handoff', 'manual', 'notification_response', 'sla_stale',
	 'no_dispatch_path', 'backfill'));
--> statement-breakpoint
ALTER TABLE "work_items" DROP COLUMN IF EXISTS "continue_sig";
