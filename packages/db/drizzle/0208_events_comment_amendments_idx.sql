-- Folding comment edits and answer reasons back into a comment (lib/comment-amendments.ts) looks up
-- the amendment rows of the commented objects. They are a handful of rows among every event of an
-- object, so a partial index holds only them. CONCURRENTLY and alone in its file, as
-- packages/db/MIGRATIONS.md asks for index builds.
-- Down: drizzle/down/0208_events_comment_amendments_idx_down.sql.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "events_comment_amendments_idx"
	ON "events" USING btree ("entity_id", "id")
	WHERE "action" IN ('comment_edited', 'comment_answer_reason');
