-- Remove the retired Driver agent from every existing workspace.
--
-- Matches only agents whose name is exactly Driver, Workspace Driver or
-- Development Driver (type = 'agent'). A custom agent with a similar name
-- (e.g. "Night Driver") is left alone.
--
-- Deletes each matched agent with the triggers and sessions it owned, and
-- clears it wherever it was set as an object's driver. Objects, flows and
-- other agents are not deleted: rows the Driver authored are handed to a
-- human in the same workspace so the FK and the audit trail stay intact.
--
-- Emits one NOTICE per workspace with the row counts it changed, so the
-- deploy log carries the evidence. Safe to re-run: after the first pass the
-- target set is empty.
--
-- Shape: the whole file is one query string (SET LOCAL + DO block, no
-- statement-breakpoint between them). The migrator sends each statement with
-- no wrapping transaction, so SET LOCAL only takes effect when it shares the
-- query message with the DO block, and Postgres applies statement_timeout to
-- each statement of a multi-statement query separately. The first version of
-- this file ran the per-agent deletes inside a loop, scanning events,
-- relationships, notifications and messages once per Driver agent, and hit
-- the statement timeout on production data. Now the Driver ids are collected
-- once and every table is scanned once with actor_id = ANY(ids).
--
-- Verify after deploy (expect zero rows in every column):
--   SELECT a.name, count(*)
--   FROM actors a
--   WHERE a.type = 'agent'
--     AND a.name IN ('Driver', 'Workspace Driver', 'Development Driver')
--   GROUP BY a.name;
--   SELECT count(*) FROM objects o JOIN actors a ON a.id = o.driver
--   WHERE a.name IN ('Driver', 'Workspace Driver', 'Development Driver');
SET LOCAL statement_timeout = 0;
DO $$
DECLARE
	target record;
	target_ws uuid;
	fallback uuid;
	ids uuid[] := '{}';
	ids_text text[] := '{}';
	fallbacks uuid[] := '{}';
	workspaces_of uuid[] := '{}';
	names text[] := '{}';
	n_actors integer := 0;
	n_triggers integer := 0;
	n_sessions integer := 0;
	n_session_logs integer := 0;
	n_drivers_cleared integer := 0;
	i integer;
BEGIN
	-- Pass 1: find every Driver agent and who inherits the rows it authored.
	-- Small tables only (actors, workspace_members, workspaces), so the
	-- per-agent lookups here are cheap.
	FOR target IN
		SELECT a.id, a.name
		FROM actors a
		WHERE a.type = 'agent'
			AND a.name IN ('Driver', 'Workspace Driver', 'Development Driver')
		ORDER BY a.id
	LOOP
		SELECT wm.workspace_id INTO target_ws
		FROM workspace_members wm
		WHERE wm.actor_id = target.id
		LIMIT 1;

		-- Who inherits the rows this agent authored: a workspace owner, then any
		-- human member, then whoever created the workspace, then whoever created
		-- the agent. Every real workspace has a human owner, so this is non-null
		-- in practice; the last resort keeps the NOT NULL FKs satisfiable.
		SELECT coalesce(
			(
				SELECT wm.actor_id
				FROM workspace_members wm
				JOIN actors h ON h.id = wm.actor_id
				WHERE wm.workspace_id = target_ws
					AND h.type = 'human' AND wm.role = 'owner'
				ORDER BY wm.joined_at NULLS LAST
				LIMIT 1
			),
			(
				SELECT wm.actor_id
				FROM workspace_members wm
				JOIN actors h ON h.id = wm.actor_id
				WHERE wm.workspace_id = target_ws
					AND h.type = 'human'
				ORDER BY wm.joined_at NULLS LAST
				LIMIT 1
			),
			(SELECT w.created_by FROM workspaces w WHERE w.id = target_ws),
			(SELECT a.created_by FROM actors a WHERE a.id = target.id),
			(SELECT a.id FROM actors a WHERE a.id <> target.id ORDER BY a.created_at NULLS LAST LIMIT 1)
		)
		INTO fallback;

		n_actors := n_actors + 1;
		ids := ids || target.id;
		ids_text := ids_text || target.id::text;
		fallbacks := fallbacks || fallback;
		workspaces_of := workspaces_of || target_ws;
		names := names || target.name;
	END LOOP;

	IF n_actors = 0 THEN
		RAISE NOTICE 'Driver removal total: % agents, % triggers, % sessions, % session logs, % object driver slots',
			n_actors, n_triggers, n_sessions, n_session_logs, n_drivers_cleared;
		RETURN;
	END IF;

	-- Pass 2: one statement per table for all Driver agents together.
	-- m(agent_id, fallback_id) pairs each Driver with its inheriting human.

	-- Sessions owned by the agents, and the logs under them. Any retry pointer
	-- from another session is cleared first so the session self-FKs release.
	UPDATE sessions s
	SET retried_session_id = NULL
	WHERE s.retried_session_id IN (SELECT id FROM sessions WHERE actor_id = ANY(ids));
	UPDATE sessions s
	SET retry_of = NULL
	WHERE s.retry_of IN (SELECT id FROM sessions WHERE actor_id = ANY(ids));

	DELETE FROM session_logs sl
	USING sessions s
	WHERE sl.session_id = s.id AND s.actor_id = ANY(ids);
	GET DIAGNOSTICS n_session_logs = ROW_COUNT;

	DELETE FROM sessions WHERE actor_id = ANY(ids);
	GET DIAGNOSTICS n_sessions = ROW_COUNT;

	-- Sessions the agents started for other agents survive, re-attributed.
	UPDATE sessions s SET created_by = m.fallback_id
	FROM unnest(ids, fallbacks) AS m(agent_id, fallback_id)
	WHERE s.created_by = m.agent_id;

	-- The Slack DM/mention responders seeded at connect time keep working:
	-- hand them to the workspace's Chief of Staff, the agent that routes
	-- incoming work, instead of deleting them. They are identifiable by the
	-- marker the Slack integration writes.
	UPDATE triggers t
	SET target_actor_id = (
		SELECT a.id
		FROM actors a
		JOIN workspace_members wm ON wm.actor_id = a.id
		WHERE wm.workspace_id = t.workspace_id
			AND a.type = 'agent'
			AND a.name = 'Chief of Staff'
		LIMIT 1
	)
	WHERE t.target_actor_id = ANY(ids)
		AND t.metadata->>'seeded_by' = 'slack-integration-default'
		AND EXISTS (
			SELECT 1
			FROM actors a
			JOIN workspace_members wm ON wm.actor_id = a.id
			WHERE wm.workspace_id = t.workspace_id
				AND a.type = 'agent'
				AND a.name = 'Chief of Staff'
		);

	-- Every other trigger they owned or targeted.
	DELETE FROM triggers WHERE target_actor_id = ANY(ids) OR created_by = ANY(ids);
	GET DIAGNOSTICS n_triggers = ROW_COUNT;

	-- Surviving triggers that name them as a hand-off or escalation target.
	UPDATE triggers SET hands_off_to_actor_id = NULL WHERE hands_off_to_actor_id = ANY(ids);
	UPDATE triggers SET escalates_to_actor_id = NULL WHERE escalates_to_actor_id = ANY(ids);

	-- Per-agent bookkeeping and history that cannot outlive the actor rows.
	DELETE FROM agent_files WHERE actor_id = ANY(ids);
	DELETE FROM notifications WHERE source_actor_id = ANY(ids) OR target_actor_id = ANY(ids);
	DELETE FROM events WHERE actor_id = ANY(ids);
	DELETE FROM relationships WHERE created_by = ANY(ids);
	DELETE FROM subscriptions WHERE actor_id = ANY(ids);
	DELETE FROM read_state WHERE actor_id = ANY(ids);
	DELETE FROM star_state WHERE actor_id = ANY(ids);
	DELETE FROM conversation_pending_turns WHERE actor_id = ANY(ids);
	DELETE FROM voice_sessions WHERE agent_actor_id = ANY(ids) OR human_actor_id = ANY(ids);
	DELETE FROM orphan_thread_detections WHERE expected_reply_actor_id = ANY(ids);
	DELETE FROM comment_mentions WHERE actor_id = ANY(ids);

	UPDATE conversation_participants SET added_by = NULL WHERE added_by = ANY(ids);
	DELETE FROM conversation_participants WHERE actor_id = ANY(ids);

	-- The agents as an object driver are cleared; rows they authored stay.
	UPDATE objects SET driver = NULL WHERE driver = ANY(ids);
	GET DIAGNOSTICS n_drivers_cleared = ROW_COUNT;
	UPDATE objects o SET created_by = m.fallback_id
	FROM unnest(ids, fallbacks) AS m(agent_id, fallback_id)
	WHERE o.created_by = m.agent_id;

	UPDATE files x SET created_by = m.fallback_id
	FROM unnest(ids, fallbacks) AS m(agent_id, fallback_id)
	WHERE x.created_by = m.agent_id;
	UPDATE imports x SET created_by = m.fallback_id
	FROM unnest(ids, fallbacks) AS m(agent_id, fallback_id)
	WHERE x.created_by = m.agent_id;
	UPDATE messages x SET actor_id = m.fallback_id
	FROM unnest(ids, fallbacks) AS m(agent_id, fallback_id)
	WHERE x.actor_id = m.agent_id;
	UPDATE conversations x SET created_by = m.fallback_id
	FROM unnest(ids, fallbacks) AS m(agent_id, fallback_id)
	WHERE x.created_by = m.agent_id;
	UPDATE workspace_invitations x SET invited_by_actor_id = m.fallback_id
	FROM unnest(ids, fallbacks) AS m(agent_id, fallback_id)
	WHERE x.invited_by_actor_id = m.agent_id;
	UPDATE file_comments x SET author_id = m.fallback_id
	FROM unnest(ids, fallbacks) AS m(agent_id, fallback_id)
	WHERE x.author_id = m.agent_id;
	UPDATE file_comments SET resolved_by = NULL WHERE resolved_by = ANY(ids);
	UPDATE file_proposals x SET author_id = m.fallback_id
	FROM unnest(ids, fallbacks) AS m(agent_id, fallback_id)
	WHERE x.author_id = m.agent_id;
	UPDATE file_proposal_changes SET decided_by = NULL WHERE decided_by = ANY(ids);
	UPDATE file_uploads x SET created_by = m.fallback_id
	FROM unnest(ids, fallbacks) AS m(agent_id, fallback_id)
	WHERE x.created_by = m.agent_id;
	UPDATE extensions SET created_by = NULL WHERE created_by = ANY(ids);
	UPDATE workspace_skills SET created_by = NULL WHERE created_by = ANY(ids);
	UPDATE integrations x SET created_by = m.fallback_id
	FROM unnest(ids, fallbacks) AS m(agent_id, fallback_id)
	WHERE x.created_by = m.agent_id;

	-- An integration an agent alone owns goes with it (its credentials).
	DELETE FROM integrations WHERE actor_id = ANY(ids);

	DELETE FROM workspace_members WHERE actor_id = ANY(ids);
	UPDATE workspaces SET billing_owner_id = NULL WHERE billing_owner_id = ANY(ids);
	UPDATE workspaces SET created_by = NULL WHERE created_by = ANY(ids);
	-- A workspace whose default chat agent was a Driver falls back to the
	-- app's normal behaviour rather than keeping a dangling id.
	UPDATE workspaces
	SET settings = settings - 'default_agent_id'
	WHERE settings->>'default_agent_id' = ANY(ids_text);

	UPDATE actors SET created_by = NULL WHERE created_by = ANY(ids);
	DELETE FROM actors WHERE id = ANY(ids);

	FOR i IN 1..n_actors LOOP
		RAISE NOTICE 'Driver removal: workspace % agent "%" (%) removed', workspaces_of[i], names[i], ids[i];
	END LOOP;

	RAISE NOTICE 'Driver removal total: % agents, % triggers, % sessions, % session logs, % object driver slots',
		n_actors, n_triggers, n_sessions, n_session_logs, n_drivers_cleared;
END $$;
