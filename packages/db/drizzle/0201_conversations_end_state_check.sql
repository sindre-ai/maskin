-- A chat that asks for a result (inbox at zero) stores one typed, machine-checkable end state.
-- The platform reads the real state at the end of each turn and sends the turn back while it is
-- not reached. One live check per chat, so one nullable column, no table.
--
-- Nullable, no default: metadata-only on Postgres, no table rewrite, and every existing chat
-- reads NULL ("no check registered"). conversations is not on the hot-tables list in
-- packages/db/MIGRATIONS.md. The shape is validated in code (apps/dev/src/lib/end-state-check.ts).
ALTER TABLE "conversations" ADD COLUMN IF NOT EXISTS "end_state_check" jsonb;
