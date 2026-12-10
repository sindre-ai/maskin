-- File comments: the files and items a reviewer attached to a comment.
--
-- Additive and nullable: no row is rewritten, so every comment stays as it is with no attachments.
-- The files are ordinary workspace files; the column keeps their ids, names and sizes.
-- Down: drizzle/down/0185_file_comment_attachments_down.sql.

ALTER TABLE "file_comments" ADD COLUMN IF NOT EXISTS "attachments" jsonb;
