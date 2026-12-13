-- YouTube failure detail (task "Keep Google's error text on failed YouTube actions"). One nullable
-- column on youtube_pending_actions that holds Google's reason and message, cut to 300 characters,
-- next to result_code, so a failed upload or write explains itself (the 25 Nov 403s could only be
-- read as "http_403"). Never the request, a token or video content.
--
-- Additive and nullable on a small table (see 0167), not on the hot-tables list (see
-- MIGRATIONS.md), so plain DDL is fine and there is nothing to backfill.
-- Down: drizzle/down/0182_youtube_result_detail_down.sql.

ALTER TABLE "youtube_pending_actions" ADD COLUMN IF NOT EXISTS "result_detail" text;
