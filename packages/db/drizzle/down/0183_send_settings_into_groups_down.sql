-- Rollback for 0183. Brings the send settings table back from the groups, the way the old code
-- read it: a group at Draft becomes ask_first for each kind in the group, a group at Read becomes
-- deny, and a group that is not set becomes always_allow. Emails from the agent's own address
-- (agent_email) are the exception, since Resend's own address email starts at Draft in the code:
-- group Full is always_allow, and group Draft or no group is ask_first, the starting table. Levels are not touched: 0183 never
-- changed them. The group columns stay until 0182 is rolled back.
--
-- Where one workspace has several integrations of one provider, the most restrictive mode wins
-- for the kind, so rolling back never opens a send.
--
-- Lives under drizzle/down/ so the forward runner never sees it.

CREATE TABLE IF NOT EXISTS "send_permissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"agent_id" uuid REFERENCES "actors"("id") ON DELETE CASCADE,
	"kind" text NOT NULL,
	"mode" text NOT NULL,
	"updated_by" uuid REFERENCES "actors"("id") ON DELETE SET NULL,
	"created_at" timestamp with time zone NOT NULL DEFAULT now(),
	"updated_at" timestamp with time zone NOT NULL DEFAULT now(),
	CONSTRAINT "send_permissions_mode_enum" CHECK ("mode" IN ('always_allow', 'ask_first', 'deny'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "send_permissions_agent_kind_uniq"
	ON "send_permissions" USING btree ("workspace_id", "agent_id", "kind")
	WHERE agent_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "send_permissions_default_kind_uniq"
	ON "send_permissions" USING btree ("workspace_id", "kind")
	WHERE agent_id IS NULL;
--> statement-breakpoint
ALTER TABLE "send_permissions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DO $$
BEGIN
	CREATE TEMP TABLE _kind_group (kind text PRIMARY KEY, provider text NOT NULL, grp text NOT NULL) ON COMMIT DROP;
	INSERT INTO _kind_group (kind, provider, grp) VALUES
		('email', 'gmail', 'send'),
		('agent_email', 'resend', 'own_address_email'),
		('linkedin_post', 'linkedin-unipile', 'posts'),
		('linkedin_post_edit', 'linkedin-unipile', 'posts'),
		('linkedin_comment', 'linkedin-unipile', 'comments'),
		('linkedin_comment_reply', 'linkedin-unipile', 'comments'),
		('linkedin_message', 'linkedin-unipile', 'messages'),
		('linkedin_inmail', 'linkedin-unipile', 'messages'),
		('linkedin_connection_request', 'linkedin-unipile', 'connection_requests'),
		('slack_message', 'slack', 'messages');

	-- Workspace defaults, from each integration's default groups (most restrictive of its integrations).
	-- bool_or is NULL when no group is saved, so the agent_email test coalesces it: no group is ask_first.
	INSERT INTO send_permissions (workspace_id, agent_id, kind, mode)
	SELECT i.workspace_id, NULL, kg.kind,
		CASE
			WHEN bool_or(i.default_group_levels ->> kg.grp = 'read') THEN 'deny'
			WHEN bool_or(i.default_group_levels ->> kg.grp = 'draft') THEN 'ask_first'
			WHEN kg.kind = 'agent_email'
				AND NOT COALESCE(bool_or(i.default_group_levels ->> kg.grp = 'read_write'), false)
				THEN 'ask_first'
			ELSE 'always_allow'
		END
	FROM integrations i
	JOIN _kind_group kg ON kg.provider = i.provider
	WHERE i.provider_mode = 'registered'
	GROUP BY i.workspace_id, kg.kind
	ON CONFLICT DO NOTHING;

	-- Each agent's own grant, per kind, from the groups saved on it.
	INSERT INTO send_permissions (workspace_id, agent_id, kind, mode)
	SELECT g.workspace_id, g.actor_id, kg.kind,
		CASE
			WHEN bool_or(g.group_levels ->> kg.grp = 'read') THEN 'deny'
			WHEN bool_or(g.group_levels ->> kg.grp = 'draft') THEN 'ask_first'
			WHEN kg.kind = 'agent_email'
				AND NOT COALESCE(bool_or(g.group_levels ->> kg.grp = 'read_write'), false)
				THEN 'ask_first'
			ELSE 'always_allow'
		END
	FROM agent_grants g
	JOIN integrations i ON i.id = g.integration_id
	JOIN _kind_group kg ON kg.provider = i.provider
	WHERE i.provider_mode = 'registered' AND g.access IN ('read', 'draft', 'read_write')
	GROUP BY g.workspace_id, g.actor_id, kg.kind
	ON CONFLICT DO NOTHING;
END $$;
