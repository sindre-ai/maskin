-- Rollback for 0204_grant_action_types.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the resolver reads the column. Without it every row covers every action
-- type, which loosens a row that listed types, so look at which rows set one before dropping.
-- The file is recorded in "_migrations"; delete its row too if you want to re-apply it.
ALTER TABLE "capability_grants" DROP CONSTRAINT IF EXISTS "capability_grants_own_shape";
ALTER TABLE "capability_grants" ADD CONSTRAINT "capability_grants_own_shape" CHECK ("narrows" OR ("agent_id" IS NOT NULL AND "audience" IS NULL AND "initiator" IS NULL AND "max_amount" IS NULL AND "max_per_day" IS NULL));
ALTER TABLE "capability_grants" DROP COLUMN IF EXISTS "action_types";
ALTER TABLE "mandates" DROP COLUMN IF EXISTS "action_types";
-- DELETE FROM "_migrations" WHERE name = '0204_grant_action_types.sql';
