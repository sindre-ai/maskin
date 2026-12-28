-- Rollback for 0207. Drops the two columns first (the FKs point at work_items), then the claims
-- and the items. No other table depends on work_items. Run the 0208 and 0209 downs before this
-- one (their indexes go with the columns anyway).
--
-- Lives under drizzle/down/ so the forward runner never sees it.

ALTER TABLE "notifications" DROP COLUMN IF EXISTS "work_item_id";
ALTER TABLE "sessions" DROP COLUMN IF EXISTS "attempt";
ALTER TABLE "sessions" DROP COLUMN IF EXISTS "work_item_id";
DROP TABLE IF EXISTS "work_item_claims";
DROP TABLE IF EXISTS "work_items";
