-- Rollback for 0206. Lives under drizzle/down/ so the forward runner never sees it.
DROP TABLE IF EXISTS "workspace_usage_snapshot_claims";
