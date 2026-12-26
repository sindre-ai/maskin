-- Numeric limits on a grant (bet "One access system for agents"): the action types a grant or a
-- mandates row covers. Amount per action and count per day already have their columns.
--
-- action_types is null (covers every type) or a list of the action types the row covers (create,
-- update, send, post, delete, ...). An action of another type goes to Ask. It only ever tightens: a
-- null column changes nothing, so every answer is the one it is today. Adding a nullable column
-- with no default is a catalog change: no lock and no backfill concern.
-- capability_grants_own_shape is replaced so an own grant (narrows false) cannot carry the list
-- either. The table is empty of person data (nothing writes to it yet), so the new check is cheap.
-- Down: drizzle/down/0204_grant_action_types_down.sql.
ALTER TABLE "mandates" ADD COLUMN IF NOT EXISTS "action_types" text[];
ALTER TABLE "capability_grants" ADD COLUMN IF NOT EXISTS "action_types" text[];
ALTER TABLE "capability_grants" DROP CONSTRAINT IF EXISTS "capability_grants_own_shape";
ALTER TABLE "capability_grants" ADD CONSTRAINT "capability_grants_own_shape" CHECK ("narrows" OR ("agent_id" IS NOT NULL AND "audience" IS NULL AND "initiator" IS NULL AND "max_amount" IS NULL AND "max_per_day" IS NULL AND "action_types" IS NULL));
