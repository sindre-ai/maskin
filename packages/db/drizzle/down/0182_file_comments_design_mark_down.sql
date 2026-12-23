-- Rollback for 0182_file_comments_design_mark.sql.
-- Lives under drizzle/down/ so the forward migration runner never picks it up.
--
-- Roll the code back first: the comments routes read and write this column. Marks already
-- saved lose their element details (the comment text and selector stay).
-- The file is recorded in "_migrations"; delete its row too if you want to re-apply it.
ALTER TABLE "file_comments" DROP COLUMN IF EXISTS "design_mark";
-- DELETE FROM "_migrations" WHERE name = '0182_file_comments_design_mark.sql';
