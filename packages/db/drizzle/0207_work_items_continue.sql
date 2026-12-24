-- Continue and human wait (bet Judge and budget per attempt, task "Start the next attempt by
-- itself"): a start the judge asked for has its own cause, and the item remembers what the last
-- continue looked like so a second identical one is caught.
--
-- work_items.cause_check gets one more value, continue. The check is swapped in two steps so no
-- long lock is held: the new check goes in NOT VALID (it applies to new writes at once and scans
-- nothing), the old one is dropped, then the new one is validated (SHARE UPDATE EXCLUSIVE, writes
-- are not blocked). Every existing row already satisfies it, since it only adds a value.
--
-- work_items.continue_sig: nullable text, no default, metadata-only. A short fingerprint of the
-- facts of the last attempt that got a continue verdict (status reached, objects produced, the
-- progress note). Two continue verdicts with the same fingerprint in a row block the item instead
-- of starting a third run.
--
-- Down: drizzle/down/0207_work_items_continue_down.sql.

ALTER TABLE "work_items" ADD CONSTRAINT "work_items_cause_check_v2" CHECK ("cause" IN
	('trigger_event', 'trigger_cron', 'trigger_reminder', 'mention', 'human_comment',
	 'human_gate', 'handoff', 'manual', 'notification_response', 'sla_stale',
	 'no_dispatch_path', 'backfill', 'continue')) NOT VALID;
--> statement-breakpoint
ALTER TABLE "work_items" DROP CONSTRAINT IF EXISTS "work_items_cause_check";
--> statement-breakpoint
ALTER TABLE "work_items" VALIDATE CONSTRAINT "work_items_cause_check_v2";
--> statement-breakpoint
ALTER TABLE "work_items" RENAME CONSTRAINT "work_items_cause_check_v2" TO "work_items_cause_check";
--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN IF NOT EXISTS "continue_sig" text;
