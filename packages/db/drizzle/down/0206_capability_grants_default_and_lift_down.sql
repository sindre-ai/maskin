-- Rollback for 0206_capability_grants_default_and_lift.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first. Rows the old shape cannot hold (the default row, chat lifts) are
-- deleted: a lift is temporary by design, and the default row only mattered for agents added later,
-- so removing them loosens nothing.
-- The file is recorded in "_migrations"; delete its row too if you want to re-apply it.
DELETE FROM "capability_grants" WHERE "agent_id" IS NULL AND NOT "narrows";
DELETE FROM "capability_grants" WHERE "conversation_id" IS NOT NULL;
DROP INDEX IF EXISTS "capability_grants_scope_uniq";
CREATE UNIQUE INDEX IF NOT EXISTS "capability_grants_scope_uniq" ON "capability_grants" USING btree ("workspace_id", coalesce("agent_id", '00000000-0000-0000-0000-000000000000'::uuid), "capability", "narrows", coalesce("audience", ''), coalesce("initiator", ''));
ALTER TABLE "capability_grants" DROP CONSTRAINT IF EXISTS "capability_grants_only_lift_expires";
ALTER TABLE "capability_grants" DROP CONSTRAINT IF EXISTS "capability_grants_lift_shape";
ALTER TABLE "capability_grants" DROP CONSTRAINT IF EXISTS "capability_grants_lift_expires";
ALTER TABLE "capability_grants" DROP CONSTRAINT IF EXISTS "capability_grants_own_shape";
ALTER TABLE "capability_grants" ADD CONSTRAINT "capability_grants_own_shape" CHECK ("narrows" OR ("agent_id" IS NOT NULL AND "audience" IS NULL AND "initiator" IS NULL AND "max_amount" IS NULL AND "max_per_day" IS NULL AND "action_types" IS NULL));
ALTER TABLE "capability_grants" DROP COLUMN IF EXISTS "conversation_id";
ALTER TABLE "capability_grants" DROP COLUMN IF EXISTS "expires_at";
-- DELETE FROM "_migrations" WHERE name = '0206_capability_grants_default_and_lift.sql';
