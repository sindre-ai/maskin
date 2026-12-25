-- A next step that is due far away says what it waits on. The platform starts the next run on a
-- task when a run ends with its step open and due; a step that carries waits_for is a wait and
-- starts nothing until it is due.
--
-- Nullable, no default: metadata-only on Postgres, no table rewrite, every existing row reads NULL.
-- next_steps is not on the hot-tables list in packages/db/MIGRATIONS.md. Steps made before the
-- deploy are treated as waits in code (SESSION_CONTINUE_FROM in services/session-continuation.ts),
-- so nothing is backfilled here.
-- Down: drizzle/down/0206_next_steps_waits_for_down.sql.
ALTER TABLE "next_steps" ADD COLUMN IF NOT EXISTS "waits_for" text;
