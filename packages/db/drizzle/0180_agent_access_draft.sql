-- Agent access: a new stored level, draft, between read and read_write.
--
-- draft prepares something a person checks (a Gmail draft) and never sends, books or deletes.
-- read_write keeps its meaning and is shown as Full. Only the two checks change: no row is
-- rewritten, so every saved agent keeps exactly the access it had.
-- Down: drizzle/down/0180_agent_access_draft_down.sql.

ALTER TABLE "agent_grants" DROP CONSTRAINT IF EXISTS "agent_grants_access_enum";
--> statement-breakpoint
ALTER TABLE "agent_grants"
	ADD CONSTRAINT "agent_grants_access_enum"
	CHECK ("access" IN ('none', 'read', 'draft', 'read_write'));
--> statement-breakpoint
ALTER TABLE "integrations" DROP CONSTRAINT IF EXISTS "integrations_default_agent_access_enum";
--> statement-breakpoint
ALTER TABLE "integrations"
	ADD CONSTRAINT "integrations_default_agent_access_enum"
	CHECK ("default_agent_access" IN ('read', 'draft', 'read_write', 'none'));
