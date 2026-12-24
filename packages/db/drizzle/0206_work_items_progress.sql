-- work_items.progress: the progress note an agent writes with report_work (bet Judge and budget
-- per attempt, task 1): what is done, what is left, the branch and files, and its own verdict on
-- itself. Capped text, written by the API, read by the judge and later by the retry.
--
-- One nullable jsonb column, no default: metadata-only on Postgres, no table rewrite, every
-- existing row reads NULL. No index: the note is read by item id.
-- Down: drizzle/down/0206_work_items_progress_down.sql.

ALTER TABLE "work_items" ADD COLUMN IF NOT EXISTS "progress" jsonb;
