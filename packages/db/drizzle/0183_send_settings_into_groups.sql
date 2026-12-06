-- Send settings fold into the access level and its action groups. Whether an agent may send, post
-- or message through Gmail, Resend, LinkedIn or Slack is now decided by its level for the tool: the
-- level of the tool's group if a person set one, else its level on the integration. Read refuses,
-- Draft sends only what a person approved, Full sends as given. The ten send settings (table
-- send_permissions) go. Needs 0182, which adds the group columns this fills.
--
-- The integration level of every row stays exactly as it is. Only groups are written. For each
-- agent and group, the lowest saved mode of the group's kinds is taken (the agent's own row, else
-- the workspace default for that kind, else the starting table: every kind always_allow except
-- agent_email, which was ask_first):
--   any deny           -> group Read
--   else any ask_first -> group Draft
--   else always_allow  -> nothing saved (the group follows the level)
-- Workspace defaults go into the integration's default groups the same way.
--
-- A group is only written when it is below the level it sits in. A group at or above the level
-- would open something, and nothing opens: an agent on Read stays on Read, whatever its kinds said.
-- One exception: Resend's own address email has a built-in level of Draft in the code, so a group
-- with nothing saved no longer follows the integration level. An always allow in force there (the
-- agent's row, else the workspace default) is saved as group Full, and only on a row that is Full
-- itself, so Read stays Read. Without it the built-in Draft would turn an agent that sent on its
-- own into one that waits. A group at Draft for the others (ask first, the starting table) is
-- written as before and is the same as the built-in level.
-- An agent that takes the integration default but has send rows of its own that differ from the
-- workspace default gets its own grant row, at the level it already has, so it keeps what it had.
-- An agent with a grant row reads only that row's groups, so every grant gets its groups written.
--
-- Kinds to groups. Gmail: email is send. Resend: agent_email is own_address_email. LinkedIn:
-- linkedin_post and linkedin_post_edit are posts, linkedin_comment and linkedin_comment_reply are
-- comments, linkedin_message and linkedin_inmail are messages, linkedin_connection_request is
-- connection_requests. Slack: slack_message is messages. manual_message has no send tool and leaves.
--
-- One DO block, so the move is atomic and every group is computed from the old settings before any
-- of them is dropped. agent_grants and integrations are small tables, not on the hot-tables list
-- (see MIGRATIONS.md), so plain UPDATEs are fine. Every group it sets is logged as a notice, so
-- the deploy log lists the agents it touched.
-- Down: drizzle/down/0183_send_settings_into_groups_down.sql.

DO $$
DECLARE
	r record;
BEGIN
	CREATE TEMP TABLE _rank (lvl text PRIMARY KEY, r int NOT NULL) ON COMMIT DROP;
	INSERT INTO _rank (lvl, r) VALUES ('none', 0), ('read', 1), ('draft', 2), ('read_write', 3);

	CREATE TEMP TABLE _kind_group (
		kind text PRIMARY KEY, provider text NOT NULL, grp text NOT NULL, starting text NOT NULL
	) ON COMMIT DROP;
	INSERT INTO _kind_group (kind, provider, grp, starting) VALUES
		('email', 'gmail', 'send', 'always_allow'),
		('agent_email', 'resend', 'own_address_email', 'ask_first'),
		('linkedin_post', 'linkedin-unipile', 'posts', 'always_allow'),
		('linkedin_post_edit', 'linkedin-unipile', 'posts', 'always_allow'),
		('linkedin_comment', 'linkedin-unipile', 'comments', 'always_allow'),
		('linkedin_comment_reply', 'linkedin-unipile', 'comments', 'always_allow'),
		('linkedin_message', 'linkedin-unipile', 'messages', 'always_allow'),
		('linkedin_inmail', 'linkedin-unipile', 'messages', 'always_allow'),
		('linkedin_connection_request', 'linkedin-unipile', 'connection_requests', 'always_allow'),
		('slack_message', 'slack', 'messages', 'always_allow');

	-- The workspace default per workspace and kind: its row, else the starting table.
	CREATE TEMP TABLE _ws_default ON COMMIT DROP AS
	SELECT w.id AS workspace_id, kg.provider, kg.grp, kg.kind, COALESCE(sp.mode, kg.starting) AS mode
	FROM workspaces w
	CROSS JOIN _kind_group kg
	LEFT JOIN send_permissions sp
		ON sp.workspace_id = w.id AND sp.kind = kg.kind AND sp.agent_id IS NULL;

	-- The level the workspace default gives each group: the lowest mode over its kinds. read_write
	-- here means always allow: the group follows the level.
	CREATE TEMP TABLE _ws_group ON COMMIT DROP AS
	SELECT workspace_id, provider, grp,
		CASE
			WHEN bool_or(mode = 'deny') THEN 'read'
			WHEN bool_or(mode = 'ask_first') THEN 'draft'
			ELSE 'read_write'
		END AS lvl
	FROM _ws_default
	GROUP BY workspace_id, provider, grp;

	-- The same for an agent that has send rows of its own: its row beats the workspace default.
	CREATE TEMP TABLE _agent_group ON COMMIT DROP AS
	SELECT d.workspace_id, a.agent_id, d.provider, d.grp,
		CASE
			WHEN bool_or(COALESCE(sp.mode, d.mode) = 'deny') THEN 'read'
			WHEN bool_or(COALESCE(sp.mode, d.mode) = 'ask_first') THEN 'draft'
			ELSE 'read_write'
		END AS lvl
	FROM _ws_default d
	JOIN (
		SELECT DISTINCT workspace_id, agent_id FROM send_permissions WHERE agent_id IS NOT NULL
	) a ON a.workspace_id = d.workspace_id
	LEFT JOIN send_permissions sp
		ON sp.workspace_id = d.workspace_id AND sp.agent_id = a.agent_id AND sp.kind = d.kind
	GROUP BY d.workspace_id, a.agent_id, d.provider, d.grp;

	-- What each integration default gets: the workspace's groups that sit below its default level.
	CREATE TEMP TABLE _default_groups ON COMMIT DROP AS
	SELECT i.id AS integration_id, i.workspace_id,
		jsonb_object_agg(wg.grp, wg.lvl)
		FILTER (WHERE rg.r < ri.r
			OR (rg.r = ri.r AND wg.provider = 'resend' AND wg.grp = 'own_address_email' AND rg.lvl = 'read_write')) AS gl
	FROM integrations i
	JOIN _ws_group wg ON wg.workspace_id = i.workspace_id AND wg.provider = i.provider
	JOIN _rank ri ON ri.lvl = i.default_agent_access::text
	JOIN _rank rg ON rg.lvl = wg.lvl
	WHERE i.provider_mode = 'registered'
	GROUP BY i.id, i.workspace_id;

	-- What an agent with send rows of its own, and no grant row, would get on each integration.
	CREATE TEMP TABLE _own_groups ON COMMIT DROP AS
	SELECT i.id AS integration_id, i.workspace_id, ag.agent_id, i.default_agent_access AS access,
		jsonb_object_agg(ag.grp, ag.lvl)
		FILTER (WHERE rg.r < ri.r
			OR (rg.r = ri.r AND ag.provider = 'resend' AND ag.grp = 'own_address_email' AND rg.lvl = 'read_write')) AS gl
	FROM integrations i
	JOIN _agent_group ag ON ag.workspace_id = i.workspace_id AND ag.provider = i.provider
	JOIN _rank ri ON ri.lvl = i.default_agent_access::text
	JOIN _rank rg ON rg.lvl = ag.lvl
	WHERE i.provider_mode = 'registered'
		AND NOT EXISTS (
			SELECT 1 FROM agent_grants g WHERE g.integration_id = i.id AND g.actor_id = ag.agent_id
		)
	GROUP BY i.id, i.workspace_id, ag.agent_id, i.default_agent_access;

	-- 1. Saved grants get their groups: the agent's own settings, else the workspace default's.
	CREATE TEMP TABLE _grant_groups ON COMMIT DROP AS
	SELECT g.id AS grant_id, g.workspace_id, g.actor_id, i.provider,
		jsonb_object_agg(wg.grp, COALESCE(ag.lvl, wg.lvl))
		FILTER (WHERE rg.r < ri.r
			OR (rg.r = ri.r AND wg.provider = 'resend' AND wg.grp = 'own_address_email' AND rg.lvl = 'read_write')) AS gl
	FROM agent_grants g
	JOIN integrations i ON i.id = g.integration_id AND i.provider_mode = 'registered'
	JOIN _ws_group wg ON wg.workspace_id = i.workspace_id AND wg.provider = i.provider
	LEFT JOIN _agent_group ag
		ON ag.workspace_id = i.workspace_id AND ag.provider = i.provider
		AND ag.grp = wg.grp AND ag.agent_id = g.actor_id
	JOIN _rank ri ON ri.lvl = g.access::text
	JOIN _rank rg ON rg.lvl = COALESCE(ag.lvl, wg.lvl)
	GROUP BY g.id, g.workspace_id, g.actor_id, i.provider;

	UPDATE agent_grants g
	SET group_levels = x.gl, updated_at = now()
	FROM _grant_groups x
	WHERE g.id = x.grant_id AND x.gl IS NOT NULL;

	-- 2. An agent that takes the default but has send rows that differ from it gets a grant row at
	-- the level it already has, so the default's groups below cannot move it.
	INSERT INTO agent_grants (workspace_id, integration_id, actor_id, access, group_levels)
	SELECT o.workspace_id, o.integration_id, o.agent_id, o.access, o.gl
	FROM _own_groups o
	LEFT JOIN _default_groups d ON d.integration_id = o.integration_id
	WHERE COALESCE(o.gl, '{}'::jsonb) <> COALESCE(d.gl, '{}'::jsonb)
	ON CONFLICT (integration_id, actor_id) DO NOTHING;

	-- 3. Integration defaults get the workspace default's groups.
	UPDATE integrations i
	SET default_group_levels = d.gl
	FROM _default_groups d
	WHERE d.integration_id = i.id AND d.gl IS NOT NULL;

	FOR r IN
		SELECT workspace_id, actor_id AS agent_id, provider, gl FROM _grant_groups WHERE gl IS NOT NULL
		UNION ALL
		SELECT o.workspace_id, o.agent_id, 'new grant row', o.gl
		FROM _own_groups o
		LEFT JOIN _default_groups d ON d.integration_id = o.integration_id
		WHERE COALESCE(o.gl, '{}'::jsonb) <> COALESCE(d.gl, '{}'::jsonb)
		UNION ALL
		SELECT workspace_id, NULL, 'integration default', gl FROM _default_groups WHERE gl IS NOT NULL
	LOOP
		RAISE NOTICE 'send settings into groups: workspace % agent % (%) groups %',
			r.workspace_id, r.agent_id, r.provider, r.gl;
	END LOOP;
END $$;
--> statement-breakpoint
DROP TABLE IF EXISTS "send_permissions";
