-- A pause says why. access_stops is the one state of a paused agent (task "Let a person pause one
-- agent"): a person's press leaves reason null, an automatic pause (the caps task) writes its reason,
-- for example "Paused after 14 sends". stopped_by stays null for an automatic pause.
-- Nullable text with no default: a catalog change, no rewrite and no lock concern. Existing stops
-- keep reason null, which reads as a person's press, as it was.
-- Down: drizzle/down/0217_access_stops_reason_down.sql.
ALTER TABLE "access_stops" ADD COLUMN IF NOT EXISTS "reason" text;
