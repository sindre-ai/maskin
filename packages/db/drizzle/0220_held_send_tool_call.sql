-- A delayed tool call (bet "One access system for agents", task "Cap sends and spend, pause on
-- bursts", part b: the delay before a call goes out).
--
-- An invoice sent, a payment made or a first message to someone new cannot be taken back after the
-- fact, so the cancel window for those is a delay before the call leaves. The hold has no saved
-- draft to rebuild the call from, so it keeps the call itself: the tool's name and its arguments as
-- JSON text. One generic sender replays them at release (kind "tool_call", a plain text value in
-- held_sends.kind, not an enum), through the integration and identity the row already names.
--
-- The arguments are financial data at rest. They are stored only for a call that is replayed, and
-- tool_args is cleared (set null) when the row is released, cancelled, put back or asked. tool_name
-- stays as the record of what was held.
--
-- Two added nullable columns on a small table, plain ALTER, no index, no backfill, the same shape
-- as 0188 and 0189. Down: drizzle/down/0220_held_send_tool_call_down.sql.
--
-- Part c of the same task adds a third nullable column here, so the merge seat clears one schema
-- gate and not two: agent_caps.cancel_window_minutes, the cancel window a person picked for one
-- agent (1, 5 or 15 minutes). Null means the default of 15. The table is small and the column
-- nullable, so there is no lock or backfill concern.
ALTER TABLE "held_sends" ADD COLUMN IF NOT EXISTS "tool_name" text;
--> statement-breakpoint
ALTER TABLE "held_sends" ADD COLUMN IF NOT EXISTS "tool_args" text;
--> statement-breakpoint
ALTER TABLE "agent_caps" ADD COLUMN IF NOT EXISTS "cancel_window_minutes" integer;
--> statement-breakpoint
ALTER TABLE "agent_caps" DROP CONSTRAINT IF EXISTS "agent_caps_cancel_window_choice";
--> statement-breakpoint
ALTER TABLE "agent_caps" ADD CONSTRAINT "agent_caps_cancel_window_choice" CHECK ("cancel_window_minutes" IS NULL OR "cancel_window_minutes" IN (1, 5, 15));
