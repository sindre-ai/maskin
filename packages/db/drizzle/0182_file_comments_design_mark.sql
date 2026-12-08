-- Design mode in the file viewer: one additive, nullable jsonb column on file_comments.
--
-- Holds what a comment on a whole element needs beyond the columns that already exist
-- (selector holds the element path): the page of the mockup it was made on, the element
-- text, its bounding box and its kind. Null for every existing comment and for pins.
-- The shape is checked by designMarkSchema in packages/shared before it is written.
-- A new nullable column with no default is a metadata-only change: no rewrite, no backfill.
-- Down: drizzle/down/0182_file_comments_design_mark_down.sql.
ALTER TABLE "file_comments" ADD COLUMN IF NOT EXISTS "design_mark" jsonb;
