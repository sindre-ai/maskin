-- Rollback for 0180. A draft row goes back to read, the closest level the old code knows, so
-- rolling the code back never gives a drafting agent more than it had.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

UPDATE "agent_grants" SET "access" = 'read' WHERE "access" = 'draft';
--> statement-breakpoint
UPDATE "integrations" SET "default_agent_access" = 'read' WHERE "default_agent_access" = 'draft';
--> statement-breakpoint
ALTER TABLE "agent_grants" DROP CONSTRAINT IF EXISTS "agent_grants_access_enum";
--> statement-breakpoint
ALTER TABLE "agent_grants"
	ADD CONSTRAINT "agent_grants_access_enum"
	CHECK ("access" IN ('none', 'read', 'read_write'));
--> statement-breakpoint
ALTER TABLE "integrations" DROP CONSTRAINT IF EXISTS "integrations_default_agent_access_enum";
--> statement-breakpoint
ALTER TABLE "integrations"
	ADD CONSTRAINT "integrations_default_agent_access_enum"
	CHECK ("default_agent_access" IN ('read', 'read_write', 'none'));
