-- History (events) can no longer be edited or deleted by the app.
--
-- 1. Scrub key-shaped strings out of event data. After the trigger below exists a leaked secret is
--    fixed by rotating it, never by editing history, so this is the last time rows are rewritten.
--    The shapes are the ones lib/voice-tool-call-redaction.ts already redacts: ank_ keys, sk- keys,
--    Slack tokens, GitHub tokens, and JWTs. 0092 and 0093 covered only two event kinds.
-- 2. Drop the foreign key from events.actor_id to actors, so deleting an agent no longer has to
--    delete its history. The agent's deleted event keeps its id, type and name.
-- 3. Refuse UPDATE and DELETE on events. The one exception is DELETE inside a transaction that set
--    maskin.purging_workspace = 'on' (workspace delete; same flag as credential_chain_snapshots,
--    migrations 0097 and 0101). INSERT is untouched, so writes are not slowed.
--
-- One file, no statement breakpoints: the runner sends it as one transaction, so the scrub, the
-- foreign key drop and the trigger land together or not at all.
-- Down: drizzle/down/0207_events_append_only_down.sql.

UPDATE events
SET data = regexp_replace(
	regexp_replace(
		regexp_replace(
			regexp_replace(
				regexp_replace(data::text, '\yank_[A-Za-z0-9]{8,}', '[redacted]', 'g'),
				'\ysk-[A-Za-z0-9_-]{16,}', '[redacted]', 'g'),
			'\yxox[abprs]-[A-Za-z0-9-]{8,}', '[redacted]', 'g'),
		'\ygh[pousr]_[A-Za-z0-9]{20,}', '[redacted]', 'g'),
	'\yeyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}', '[redacted]', 'g')::jsonb
WHERE data IS NOT NULL
	AND data::text ~ '\y(ank_[A-Za-z0-9]{8,}|sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})';

ALTER TABLE "events" DROP CONSTRAINT IF EXISTS "events_actor_id_actors_id_fk";

CREATE OR REPLACE FUNCTION events_append_only() RETURNS trigger
	LANGUAGE plpgsql AS
$$
BEGIN
	IF TG_OP = 'DELETE' AND current_setting('maskin.purging_workspace', true) = 'on' THEN
		RETURN OLD;
	END IF;
	RAISE EXCEPTION 'events is append-only';
END
$$;

DROP TRIGGER IF EXISTS events_append_only ON "events";
CREATE TRIGGER events_append_only
	BEFORE UPDATE OR DELETE ON "events"
	FOR EACH ROW
	EXECUTE FUNCTION events_append_only();
