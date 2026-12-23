import type { AgentGroupLevel, GroupLevels } from '@maskin/db/schema'
import { verbOf } from './tool-kinds'

/**
 * Named groups of actions inside one integration (LinkedIn posts, Slack deletes). A person can set
 * a level for a group on an agent's access row; a group left alone follows the row's level. This
 * map is the one place that says which tool is in which group, so the tool list the agent sees,
 * the gateway, the hosted servers and the send gate cannot disagree.
 *
 * A group holds only tools that write. Reads stay with the integration level, and so does a write
 * that is in no group: a tool nobody placed follows the integration level and is never opened by
 * this map. Tools are listed by exact name (a per-identity LinkedIn prefix is stripped, as in
 * tool-kinds.ts), never by a prefix or a verb. A test keeps it in step with the tools each
 * provider registers: a new tool must be placed in a group or listed in NO_GROUP_TOOLS.
 */
export interface ActionGroup {
	/** Stored key in group_levels. Never rename one: a stored key the code no longer knows is ignored. */
	key: string
	/** What a person recognises: "Posts". */
	label: string
	/** Exact tool names that write. */
	tools: readonly string[]
	/**
	 * Whether Draft means something here: the tool sends, and the draft a person approves exists
	 * (save the draft, a person approves it, then it goes out). The send gate decides a send by the
	 * level of the tool's group. A group with no draft path takes Read or Full only, so Draft can
	 * never silently mean Read.
	 */
	draft: boolean
	/**
	 * A built-in level for a group nobody has set, used instead of the integration level. Today only
	 * Draft, and only on Resend's own address email (see effectiveLevel): the send settings table
	 * used to start that kind at Ask first, and a group with no saved level would otherwise follow
	 * the integration level and let a new agent on Full send directly. It only caps: an agent on
	 * Read or No access stays there, and only a saved Full on the group lifts it. Other groups
	 * have no default.
	 */
	defaultLevel?: 'draft'
}

export const ACTION_GROUPS: Readonly<Record<string, readonly ActionGroup[]>> = {
	'linkedin-unipile': [
		{
			key: 'posts',
			label: 'Posts',
			tools: ['publish_post', 'edit_post'],
			draft: true,
		},
		{
			key: 'comments',
			label: 'Comments',
			tools: ['comment_on_post', 'reply_to_comment'],
			draft: true,
		},
		{
			key: 'messages',
			label: 'Messages',
			tools: ['send_message', 'reply'],
			draft: true,
		},
		{
			key: 'connection_requests',
			label: 'Connection requests',
			tools: ['send_connection_request'],
			draft: true,
		},
		// Neither tool sends or has a draft: Read or Full only, and never inside posts or
		// connection requests, where a group at Draft would silently mean Read.
		{
			key: 'withdraw_delete',
			label: 'Withdraw and delete',
			tools: ['delete_post', 'withdraw_invitation'],
			draft: false,
		},
	],
	// Gmail has one tool that sends: gmail_send_email, which reaches the send gate. A reply is the
	// same tool (with reply_to). Google's hosted server has no reply or forward tool, so there is
	// no group for either.
	gmail: [
		{
			key: 'send',
			label: 'Send email',
			tools: ['gmail_send_email'],
			draft: true,
		},
	],
	slack: [
		{
			key: 'messages',
			label: 'Messages',
			tools: ['slack_send_message', 'slack_update_message'],
			draft: true,
		},
		{
			key: 'reactions',
			label: 'Reactions',
			tools: ['slack_add_reaction'],
			draft: false,
		},
		{
			key: 'deletes',
			label: 'Deletes',
			tools: ['slack_delete_message'],
			draft: false,
		},
	],
	// The tools the send gate holds for emails from the agent's own address: resend_send_email (served by Maskin) and
	// the send tools of Resend's own server. Everything else on Resend follows the integration level.
	resend: [
		{
			key: 'own_address_email',
			label: 'Email from own address',
			tools: [
				'resend_send_email',
				'send-email',
				'send-batch-emails',
				'send-broadcast',
				'send-inbox-draft',
				'send-new-inbox-email',
				'reply-to-inbox-thread-email',
				'forward-inbox-thread-email',
			],
			draft: true,
			defaultLevel: 'draft',
		},
	],
	// GitHub's own server (the github-<owner> entry, tool names unprefixed), by exact name. Reads
	// stay with the integration level. None of these has a draft path, so each group takes Read or
	// Full only. Nothing here gates a call yet: the server runs in the agent's container, so the
	// groups only say where a tool belongs for the gate that will read them.
	github: [
		{
			key: 'issues_comments',
			label: 'Issues and comments',
			tools: [
				'issue_write',
				'sub_issue_write',
				'add_issue_comment',
				'update_issue_comment',
				'add_reply_to_pull_request_comment',
				'add_comment_to_pending_review',
			],
			draft: false,
		},
		{
			key: 'branches_pushes',
			label: 'Branches and pushes',
			tools: ['create_branch', 'create_or_update_file', 'delete_file', 'push_files'],
			draft: false,
		},
		{
			key: 'pull_requests_merges',
			label: 'Pull requests and merges',
			tools: [
				'create_pull_request',
				'update_pull_request',
				'update_pull_request_branch',
				'pull_request_review_write',
				'merge_pull_request',
			],
			draft: false,
		},
		{
			key: 'admin',
			label: 'Repository admin',
			tools: ['create_repository', 'delete_repository', 'fork_repository', 'actions_run_trigger'],
			draft: false,
		},
	],
}

/**
 * Writes on a provider with groups that are on purpose in no group: they follow the integration
 * level. Listing one here is the decision; leaving a registered tool out of both this and
 * ACTION_GROUPS fails the test.
 */
export const NO_GROUP_TOOLS: Readonly<Record<string, readonly string[]>> = {
	// join_channel adds the bot to a channel, open_conversation opens a direct message. Neither
	// sends a message.
	slack: ['slack_join_channel', 'slack_open_conversation'],
	'linkedin-unipile': [],
	// gmail_change_labels archives and labels a thread, and gmail_archive_threads archives many at
	// once: neither sends anything. The hosted Gmail server also lists send, reply and forward tools
	// that are in no group and not behind the send gate.
	gmail: ['gmail_change_labels', 'gmail_archive_threads'],
	resend: [],
	github: [],
}

/** The groups of a provider, empty when it has none. */
export function groupsOf(provider: string): readonly ActionGroup[] {
	return Object.hasOwn(ACTION_GROUPS, provider) ? (ACTION_GROUPS[provider] ?? []) : []
}

/** Whether a person can set group levels on this provider. */
export const providerHasGroups = (provider: string): boolean => groupsOf(provider).length > 0

/** The group a tool is in, or undefined when it is in none (it then follows the integration level). */
export function groupOfTool(provider: string, toolName: string): ActionGroup | undefined {
	const verb = verbOf(toolName)
	return groupsOf(provider).find((g) => g.tools.includes(toolName) || g.tools.includes(verb))
}

/** The levels a person may set on a group: Draft only where the group has a draft path. */
export function groupLevelsAllowed(group: ActionGroup): readonly AgentGroupLevel[] {
	return group.draft ? ['read', 'draft', 'read_write'] : ['read', 'read_write']
}

const GROUP_LEVELS: readonly string[] = ['read', 'draft', 'read_write']

/**
 * The group levels that count, from what is stored. Keys the code does not know (a removed group,
 * a provider without groups) are ignored and follow the integration level. A known group with a
 * level that group cannot take (Draft with no draft path, or a value that is not a level) reads
 * as Read, the safe side, so a bad row never opens anything. A tool in no group is never touched.
 */
export function effectiveGroupLevels(provider: string, stored: unknown): GroupLevels {
	if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
	const out: GroupLevels = {}
	for (const group of groupsOf(provider)) {
		if (!Object.hasOwn(stored, group.key)) continue
		const level = (stored as Record<string, unknown>)[group.key]
		out[group.key] =
			typeof level === 'string' && groupLevelsAllowed(group).includes(level as AgentGroupLevel)
				? (level as AgentGroupLevel)
				: 'read'
	}
	return out
}

export type GroupLevelsCheck =
	| { ok: true; levels: GroupLevels | null }
	| { ok: false; group: string; reason: 'not_a_level' | 'draft_unavailable' }

/**
 * Checks group levels a person (or a tool) wants to save. Unknown group keys are dropped, so they
 * follow the integration level. A level that is not Read, Draft or Full is refused, and so is
 * Draft on a group with no draft path. An empty result saves as null: no group set.
 */
export function checkGroupLevels(provider: string, input: unknown): GroupLevelsCheck {
	if (input === null || input === undefined) return { ok: true, levels: null }
	if (typeof input !== 'object' || Array.isArray(input)) {
		return { ok: false, group: '', reason: 'not_a_level' }
	}
	const levels: GroupLevels = {}
	for (const group of groupsOf(provider)) {
		if (!Object.hasOwn(input, group.key)) continue
		const level = (input as Record<string, unknown>)[group.key]
		if (typeof level !== 'string' || !GROUP_LEVELS.includes(level)) {
			return { ok: false, group: group.key, reason: 'not_a_level' }
		}
		if (level === 'draft' && !group.draft) {
			return { ok: false, group: group.key, reason: 'draft_unavailable' }
		}
		levels[group.key] = level as AgentGroupLevel
	}
	return { ok: true, levels: Object.keys(levels).length > 0 ? levels : null }
}

/** The groups of a provider as a screen lists them: key, label and whether Draft is a choice. */
export function actionGroupsOf(provider: string): { key: string; label: string; draft: boolean }[] {
	return groupsOf(provider).map(({ key, label, draft }) => ({ key, label, draft }))
}

/** The stored group levels as a screen shows them (see effectiveGroupLevels), or null when none is set. */
export function shownGroupLevels(provider: string, stored: unknown): GroupLevels | null {
	const levels = effectiveGroupLevels(provider, stored)
	return Object.keys(levels).length > 0 ? levels : null
}
