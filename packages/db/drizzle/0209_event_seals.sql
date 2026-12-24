-- Seals over history. Every 10 minutes a job seals, per workspace, the history rows that are older
-- than 10 minutes and not sealed yet: the id range, the row count, and a hash of the previous seal
-- plus every row in the range in id order (apps/dev/src/lib/history-seals.ts). An exported file can
-- then be checked offline: edit one row and the seal over it no longer matches.
--
-- Append-only by the same rule as events (migration 0207): UPDATE is refused, DELETE only inside a
-- workspace delete (the purge flag, or the foreign key cascade from workspaces).
-- Down: drizzle/down/0209_event_seals_down.sql.

CREATE TABLE IF NOT EXISTS "event_seals" (
	"id" bigserial PRIMARY KEY,
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"from_event_id" bigint NOT NULL,
	"to_event_id" bigint NOT NULL,
	"row_count" integer NOT NULL,
	"first_created_at" timestamp with time zone NOT NULL,
	"last_created_at" timestamp with time zone NOT NULL,
	"prev_seal_hash" text NOT NULL DEFAULT '',
	"seal_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL DEFAULT now(),
	CONSTRAINT "event_seals_range_check" CHECK ("to_event_id" >= "from_event_id"),
	CONSTRAINT "event_seals_workspace_from_unique" UNIQUE ("workspace_id", "from_event_id")
);

CREATE OR REPLACE FUNCTION event_seals_append_only() RETURNS trigger
	LANGUAGE plpgsql AS
$$
BEGIN
	IF TG_OP = 'DELETE' AND (
		current_setting('maskin.purging_workspace', true) = 'on'
		OR pg_trigger_depth() > 1
	) THEN
		RETURN OLD;
	END IF;
	RAISE EXCEPTION 'event_seals is append-only';
END
$$;

DROP TRIGGER IF EXISTS event_seals_append_only ON "event_seals";
CREATE TRIGGER event_seals_append_only
	BEFORE UPDATE OR DELETE ON "event_seals"
	FOR EACH ROW
	EXECUTE FUNCTION event_seals_append_only();
