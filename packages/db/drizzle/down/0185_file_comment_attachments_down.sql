-- Rollback for 0185_file_comment_attachments.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
-- Drops the column. The attached files themselves stay in the workspace; only the link from a
-- comment to them is lost.
ALTER TABLE "file_comments" DROP COLUMN IF EXISTS "attachments";
