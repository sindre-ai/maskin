-- Rollback for 0202_relationships_ended_at.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Roll back 0204 and 0203 first. Dropping the column forgets which links were closed: they all
-- read as open again, so close them again by hand if that matters.
ALTER TABLE "relationships" DROP COLUMN IF EXISTS "ended_at";
