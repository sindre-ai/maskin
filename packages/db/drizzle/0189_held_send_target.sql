-- The provider-side target a held send needs beyond its draft (bet "Mandates, autonomy and trace
-- for every actor", task 5, "Wire holds and senders into send paths").
--
-- Some sends name their destination in the tool call rather than on the draft: a Slack reply passes
-- the parent message's `ts` so it lands in the thread. A send held for the undo window is rebuilt
-- from the draft at release, so without this column a held thread reply would land at the channel
-- root. The tool records the target at hold time and the sender reads it at release. Null means the
-- send has no target beyond the draft.
--
-- Small table, plain ALTER, nullable, no index. Down: drizzle/down/0189_held_send_target_down.sql.
ALTER TABLE "held_sends" ADD COLUMN IF NOT EXISTS "target" text;

