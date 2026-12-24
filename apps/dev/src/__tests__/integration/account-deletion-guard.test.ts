import { describe, expect, it } from 'vitest'
import { sql } from './global-setup'

// Account deletion keeps the actor row (records elsewhere reference it) and scrubs it, so the
// ON DELETE CASCADE of a foreign key to `actors` never fires. Every table that references an
// actor therefore has to be answered for here: erased by `POST /api/account/delete`, or kept on
// purpose with a reason. A new table with an actor column fails this test until someone decides
// which, which is how the push-token tables were missed the first time.

/** Deleted by routes/account.ts. */
const ERASED = new Set([
	'api_keys',
	'device_auth_codes',
	'device_tokens',
	'for_you_dismissals',
	'live_activity_cards',
	'live_activity_follows',
	'live_activity_tokens',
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
	'web_push_subscriptions',
	'workspace_members',
])

/** Kept on purpose: table -> why. Keep this short and honest. */
const KEPT: Record<string, string> = {
	// Attribution: the actor stays as a "Deleted user" so what they made keeps its author.
	actors: 'self-reference (created_by / owner); the row itself is scrubbed, not deleted',
	events: 'audit log; the actor is shown as a deleted user',
	objects: 'content authored or driven by the person is kept, attributed to the deleted user',
	relationships: 'content edge created by the person is kept',
	messages: 'chat content is kept, attributed to the deleted user',
	message_reactions: 'attached to kept messages',
	message_thread_reads: 'attached to kept threads',
	conversations: 'created_by on a kept conversation',
	conversation_participants: 'membership record of a kept conversation',
	conversation_pending_turns: 'agent turn queue of a kept conversation (agent actor, not a person)',
	files: 'content authored by the person is kept',
	file_comments: 'content authored by the person is kept',
	file_proposals: 'content authored by the person is kept, attributed to the deleted user',
	file_proposal_changes: 'decided_by on a kept proposal; the decision stays with the deleted user',
	next_steps:
		'owner / created_by / blocked-on actor of a step on a kept object (owner and created_by are ON DELETE SET NULL); the step stays, attributed to the deleted user',
	job_go_aheads:
		'granted_by is the person who said yes on a kept job; the row stays as the record of who allowed what (it ends when the job closes), attributed to the deleted user',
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
	workspaces: 'created_by / billing_owner_id; deletion is blocked until billing is handed over',
	triggers: 'created_by / target agent on workspace automation',
	sessions: 'agent run history; actor is the agent or the person who started it',
	trash:
		'deleted_by is who deleted a restorable row in a kept workspace (ON DELETE SET NULL); the row stays, attributed to the deleted user',
	check_results:
		'checker and author are agents; the row holds ids, a content hash and check counts, no message text, and belongs to a kept draft',
	check_eval_cases:
		'answered_by is who approved a kept draft; the stored text is a copy of that draft, which account deletion keeps too, attributed to the deleted user',
	voice_sessions: 'call record in a kept workspace',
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
	// Known gaps, not fixed here (follow-up): these can still carry the person's identity.
	integrations:
		'FOLLOW-UP: actor_id = who connected it; may hold a personal credential. Workspace-owned, so not erased here',
	workspace_invitations:
		'FOLLOW-UP: invited_by / accepted_by on invites; may keep an invitee email after the account is erased',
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
