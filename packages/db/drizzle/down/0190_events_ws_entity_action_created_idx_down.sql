-- Rollback for 0190. Nothing breaks without it; the event lookups go back to scanning.
DROP INDEX CONCURRENTLY IF EXISTS "events_ws_entity_action_created_idx";
