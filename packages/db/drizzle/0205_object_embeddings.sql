-- Meaning copies (embeddings) of items, for search by meaning. One row per item.
--
-- Only created when the database offers the pgvector extension (pg_available_extensions). On a
-- plain Postgres (the self-host image, local dev) nothing is created and nothing changes. If the
-- extension is offered but cannot be turned on or the table cannot be made (no rights, wrong
-- schema), the block logs a notice and skips, so a deploy never fails on this migration. The app
-- reads the table only after checking that the extension and the table exist.
--
-- New, empty table, written one row at a time in the background: not on the hot-tables list
-- (see MIGRATIONS.md), so plain DDL is fine and there is nothing to backfill here. The catch-up
-- run (apps/dev/src/scripts/embed-objects.ts) fills it. Row-level security is on because 0111
-- ran before this table existed. The vector size (1024) is fixed by the embedding model.
-- Down: drizzle/down/0205_object_embeddings_down.sql.
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
		CREATE EXTENSION IF NOT EXISTS vector;
		CREATE TABLE IF NOT EXISTS "object_embeddings" (
			"object_id" uuid PRIMARY KEY REFERENCES "objects"("id") ON DELETE CASCADE,
			"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
			"embedding" vector(1024) NOT NULL,
			"model" text NOT NULL,
			"text_hash" text NOT NULL,
			"updated_at" timestamp with time zone NOT NULL DEFAULT now()
		);
		ALTER TABLE "object_embeddings" ENABLE ROW LEVEL SECURITY;
		CREATE INDEX IF NOT EXISTS "object_embeddings_workspace_idx" ON "object_embeddings" ("workspace_id");
		CREATE INDEX IF NOT EXISTS "object_embeddings_embedding_idx"
			ON "object_embeddings" USING hnsw ("embedding" vector_cosine_ops);
	END IF;
EXCEPTION WHEN OTHERS THEN
	RAISE NOTICE 'object_embeddings skipped: %', SQLERRM;
END
$$;
