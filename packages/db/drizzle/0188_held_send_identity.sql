-- The integration and fan-out identity that will send a held send (bet "Mandates, autonomy and
-- trace for every actor", task 5, "Wire holds and senders into send paths").
--
-- A workspace can have several accounts of one provider (two Gmail addresses, several LinkedIn
-- pages or profiles). A send held for the undo window must go out through the same account and
-- identity the agent called from, so the row records both at hold time and the sender reads them
-- at release. Null means the single active integration is used.
--
-- Small table, plain ALTER, no index. Down: drizzle/down/0188_held_send_identity_down.sql.
ALTER TABLE "held_sends" ADD COLUMN IF NOT EXISTS "integration_id" uuid;
ALTER TABLE "held_sends" ADD COLUMN IF NOT EXISTS "identity_slug" text;

