-- Rollback for 0208_work_items_progress.sql. The note is only a working record; dropping it loses
-- nothing the judge label (in last_outcome) does not already carry.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

ALTER TABLE "work_items" DROP COLUMN IF EXISTS "progress";
