import { describe, expect, it } from 'vitest'
import { sql } from './global-setup'

// Account deletion keeps the actor row (records elsewhere reference it) and scrubs it, so the
// ON DELETE CASCADE of a foreign key to `actors` never fires. Every table that references an
// actor therefore has to be answered for here: erased by `POST /api/account/delete`, or kept on
// purpose with a reason. A new table with an actor column fails this test until someone decides
// which, which is how the push-token tables were missed the first time.

/** Deleted by routes/account.ts. comment_mentions has no foreign key, so only the deletion test sees it. */
const ERASED = new Set([
	'api_keys',
	'conversation_participants',
	'device_auth_codes',
	'device_tokens',
	'for_you_dismissals',
	'job_go_aheads',
	'live_activity_cards',
	'live_activity_follows',
	'live_activity_tokens',
	'message_reactions',
	'message_thread_reads',
	'notification_preferences',
	'notifications',
	'oauth_grants',
	'password_reset_tokens',
	'read_state',
	'receipt_intakes',
	'search_opens',
	'slack_user_links',
	'star_state',
	'subscriptions',
	'user_display_settings',
	'voice_sessions',
	'web_push_subscriptions',
	'workspace_members',
])

/** Kept on purpose: table -> why. Keep this short and honest. */
const KEPT: Record<string, string> = {
	// Attribution: the actor stays as a "Deleted user" so what they made keeps its author.
	actors: 'self-reference (created_by / owner); the row itself is scrubbed, not deleted',
	// events is not listed: since migration 0207 events.actor_id has no foreign key to actors, so
	// history stays append-only and attributed to the deleted user without any rule here.
	objects: 'content authored or driven by the person is kept, attributed to the deleted user',
	relationships: 'content edge created by the person is kept',
	messages: 'chat content is kept, attributed to the deleted user',
	conversations: 'created_by on a kept conversation',
	conversation_pending_turns: 'agent turn queue of a kept conversation (agent actor, not a person)',
	files: 'content authored by the person is kept',
	file_comments: 'content authored by the person is kept',
	file_proposals: 'content authored by the person is kept, attributed to the deleted user',
	file_proposal_changes: 'decided_by on a kept proposal; the decision stays with the deleted user',
	next_steps:
		'owner / created_by / blocked-on actor of a step on a kept object (owner and created_by are ON DELETE SET NULL); the step stays, attributed to the deleted user',
	done_when_lines:
		'approved_by is the person who approved a kept job\u2019s list (ON DELETE SET NULL); the lines stay as the record of what was agreed',
	job_outcomes:
		'accepted_by is the person who accepted a kept job\u2019s work (ON DELETE SET NULL); the row stays as the record of how checking ended',
	file_uploads:
		'transient ledger of an in-flight upload; the reaper aborts the stored upload and settles the row when it expires, so erasing it here would strand the stored parts',
	for_you_withdrawals:
		'withdrawn_by is who retired a dead card (ON DELETE SET NULL); the row must stay, or the card comes back',
	mandates:
		'set_by is the person who set a rule (ON DELETE SET NULL); the rule stays when the person leaves, and the agent column cascades with the agent',
	access_stops:
		'stopped_by and resumed_by are the person who pressed Stop or Resume (ON DELETE SET NULL); the row stays as the record of who stopped an agent and when, and the agent column cascades with the agent',
	access_protections:
		'set_by is the person who turned a protection on (ON DELETE SET NULL); the setting stays when the person leaves',
	agent_caps:
		'set_by is the person who set a cap (ON DELETE SET NULL); the cap stays when the person leaves, and the agent column cascades with the agent',
	capability_grants:
		'set_by is the person who set a grant (ON DELETE SET NULL); the grant stays when the person leaves, and the agent column cascades with the agent',
	held_sends:
		'cancelled_by and put_back_by are who tapped (ON DELETE SET NULL); the row holds ids and a content hash, no message text, and stays so what was held and how it ended can still be read',
	saved_views:
		'created_by on a shared workspace view (ON DELETE SET NULL); the view stays when its author leaves',
	support_relay_pairs:
		'names the hidden relay actors of a support chat, which are never a person\u2019s account; the pair goes with the workspace purge',
	workspace_skills: 'created_by on workspace content',
	workspace_ai_usage:
		'plan-spend ledger of a kept workspace (actor_id is ON DELETE SET NULL); the cost stays billed',
	work_items:
		'record of an agent start; the assignee is an agent (cascades with the agent) and blocked_on_actor_id is ON DELETE SET NULL, so no person is named; it goes with the workspace purge',
	workspaces: 'created_by / billing_owner_id; deletion is blocked until billing is handed over',
	triggers: 'created_by / target agent on workspace automation',
	sessions: 'agent run history; actor is the agent or the person who started it',
	trash:
		'deleted_by is who deleted a restorable row in a kept workspace (ON DELETE SET NULL); the row stays, attributed to the deleted user',
	check_results:
		'checker and author are agents; the row holds ids, a content hash and check counts, no message text, and belongs to a kept draft',
	check_eval_cases:
		'answered_by is who approved a kept draft; the stored text is a copy of that draft, which account deletion keeps too, attributed to the deleted user',
	pending_item_changes:
		'proposed_by and resolved_by are who asked and who tapped (ON DELETE SET NULL); the row stays as the record of what was asked of a kept item and how it ended, attributed to the deleted user',
	imports: 'import record in a kept workspace',
	orphan_thread_detections: 'internal detector state keyed on a kept thread',
	// Agent-side tables: the actor_id is an agent, not the person.
	agent_files: 'belongs to an agent actor',
	agent_skills: 'belongs to an agent actor',
	agent_grants: 'grants to an agent actor; created_by is attribution',
	agent_chat_grants: 'grants to an agent actor; created_by is attribution',
	extensions:
		'created_by on a workspace-owned custom integration; kept, attributed to the deleted user',
	blocked_tool_calls: 'audit row of a refused tool call by an agent actor, in a kept workspace',
	comment_responder_claims:
		'dedupe ledger of which agent answers a kept comment (agent actor, not a person); cascades with the comment event',
	integrations:
		'created_by / actor_id is who connected it. The route wipes the secret and its key, marks the row inactive (needs a reconnect) and notifies the owners; the row, its config and other people\u2019s agent access stay so an owner can reconnect. owner_actor_id is a pointer to an agent',
	workspace_invitations:
		'invited_by / accepted_by / revoked_by on invites of other workspaces; the row stays, the person\u2019s address on it is blanked by the route',
}

describe('guard: account deletion answers for every table that references an actor', () => {
	it('erases or explicitly keeps each one', async () => {
		const rows = await sql<{ child: string }[]>`
			SELECT DISTINCT c.conrelid::regclass::text AS child
			FROM pg_constraint c
			WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
				AND c.confrelid = 'actors'::regclass`
		const children = rows.map((r) => r.child).sort()

		const unhandled = children.filter((t) => !ERASED.has(t) && !(t in KEPT))
		expect(
			unhandled,
			'a table references actors but account deletion neither erases it (routes/account.ts) nor lists it in KEPT with a reason',
		).toEqual([])

		const real = new Set(children)
		const stale = [...ERASED, ...Object.keys(KEPT)].filter((t) => !real.has(t))
		expect(stale, 'these entries no longer reference actors').toEqual([])
	})
})
