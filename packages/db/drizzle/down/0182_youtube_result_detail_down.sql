-- Rollback for 0182_youtube_result_detail.sql. Drops the stored Google error text. Roll back the
-- code that writes the column first.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

ALTER TABLE "youtube_pending_actions" DROP COLUMN IF EXISTS "result_detail";
