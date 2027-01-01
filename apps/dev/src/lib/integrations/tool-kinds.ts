import { DINERO_DRAFT_TOOLS, DINERO_READ_TOOLS } from './providers/dinero/tool-levels'
import {
	NUMINA_READ_TOOLS,
	RESEND_NUMINA_DRAFT_TOOLS,
	RESEND_READ_TOOLS,
} from './tool-levels-resend-numina'

/**
 * Whether an integration tool only reads or can change something. The gate in
 * tool-gate.ts uses this to decide which tools a read-only agent may call.
 *
 * Fail-closed: a tool nobody classified is a write. A wrong "write" costs a refused
 * call and an obvious message; a wrong "read" lets an agent take an action it was
 * never allowed to.
 *
 * Order of evidence, strongest first:
 *   1. the curated sets below, for tools we register ourselves (Slack, LinkedIn, Meet, Drive,
 *      Search Console, YouTube);
 *   2. the server's own MCP annotation (readOnlyHint), for hosted servers we do not
 *      control, and only when it says read-only — destructiveHint or a missing hint
 *      never makes a tool a read;
 *   3. a conservative name heuristic for hosted servers that send no annotations.
 */
export type ToolKind = 'read' | 'write'

/**
 * The lowest access level a tool needs. 'write' (the kind) is everything that is not a read:
 * a tool at 'draft' only prepares something a person checks, a tool at 'full' sends, posts,
 * books or deletes. Anything not placed in READ_TOOLS or DRAFT_TOOLS is full.
 */
export type ToolLevel = 'read' | 'draft' | 'full'

export interface ToolAnnotationsLike {
	readOnlyHint?: boolean
	destructiveHint?: boolean
}

/** Read tools per provider. Everything registered by a provider but not listed here is a write. */
const READ_TOOLS: Record<string, ReadonlySet<string>> = {
	slack: new Set([
		'slack_list_channels',
		'slack_list_users',
		'slack_get_permalink',
		'slack_get_channel_history',
		'slack_get_thread_replies',
		'slack_conversations_info',
	]),
	'google-meet': new Set([
		'google_meet__list_conference_records',
		'google_meet__get_conference_record',
		'google_meet__list_participants',
		'google_meet__get_transcript_entries',
		'google_meet__list_recordings',
	]),
	// watch_folder is deliberately absent: it registers a Google push channel, so it is a write.
	'google-drive': new Set([
		'google_drive__search_files',
		'google_drive__list_folder',
		'google_drive__get_file_bytes',
		'google_drive__get_document_structured',
		'google_drive__get_sheet_range',
	]),
	'google-search-console': new Set(['inspect_url', 'list_sites', 'list_sitemaps', 'get_sitemap']),
	// Maskin-hosted and read-only. Curated, so a tool added later is a write until it is listed here.
	youtube: new Set([
		'youtube__get_channel',
		'youtube__get_video_stats',
		'youtube__get_analytics',
		'youtube__list_recent_videos',
		'youtube__search',
		'youtube__get_public_channel',
		'youtube__get_public_videos',
		'youtube__list_public_uploads',
		'youtube__get_upload_status',
		'youtube__list_comments',
		'youtube__list_held_comments',
		'youtube__get_own_captions',
	]),
	// iCloud, served by Maskin: mail only, and no tool can send, move, delete or edit. Curated, so a
	// tool added later is a write until it is listed here.
	icloud: new Set(['icloud_list_folders', 'icloud_search_mail', 'icloud_read_message']),
	// Self-hosted WordPress, served by Maskin. Curated, so a tool added later is a write until it is
	// listed here. The four create and edit tools are writes by omission.
	'wordpress-self-hosted': new Set([
		'wordpress_check_connection',
		'wordpress_list_posts',
		'wordpress_get_post',
		'wordpress_list_pages',
		'wordpress_get_page',
		'wordpress_list_media',
		'wordpress_get_media',
	]),
	// WordPress.com's hosted server (checked 2 Dec 2026 against a live tools/list). Only the three discovery
	// tools are reads. `execute` runs any ability, read or write, so it is a write by omission and a
	// read-only agent cannot use it. The server itself asks for confirmation on non-read abilities.
	wordpress: new Set(['search', 'describe', 'docs']),
	// Outlook calendar and mail and OneDrive and SharePoint files, served by Maskin. Curated, so a tool added later (outlook_create_draft
	// included) is a write until it is listed here.
	microsoft: new Set([
		'outlook_list_events',
		'outlook_get_event',
		'outlook_search_events',
		'outlook_list_messages',
		'outlook_get_message',
		'outlook_search_messages',
		'sharepoint_search_sites',
		'onedrive_list_files',
		'onedrive_search_files',
		'onedrive_get_file',
	]),
	// Azure DevOps (core, repos, wit and pipelines toolsets), from Microsoft's published tool list
	// (19 Nov 2026, not yet checked against a live tools/list). Its tools are dispatchers that take an
	// `action`, and the read and write sides are separate tools (the writes end in `_write`, or are
	// repo_create_branch and the attachment upload and link tools), so a whole tool is a read or a write.
	// The names are not read verbs (wit_work_item), so without this a Read agent would be refused all of them.
	'azure-devops': new Set([
		'core_list_orgs',
		'core_list_projects',
		'core_list_project_teams',
		'core_list_group_members',
		'repo_pull_request',
		'repo_pull_request_thread',
		'repo_repository',
		'repo_branch',
		'repo_file',
		'repo_search_commits',
		'search_code',
		'wit_work_item',
		'wit_query',
		'wit_query_by_wiql',
		'wit_backlog',
		'search_workitem',
		'wit_work_item_attachment',
		'pipelines_build',
		'pipelines_build_log',
		'pipelines_definition',
		'pipelines_run',
		'pipelines_artifact',
	]),
	// Zoom's hosted server (checked against Zoom's published tool list on 20 Nov 2026, not yet against a
	// live tools/list). Only the four tools the requested scopes cover are reads. search_zoom, the Docs
	// and Hub tools are left out: they need scopes Maskin does not ask for, and some of them write.
	zoom: new Set([
		'search_meetings',
		'get_meeting_assets',
		'get_recording_resource',
		'recordings_list',
	]),
	// Stripe's hosted tool names are not read verbs (stripe_api_read), and stripe_api_write takes
	// any POST, PATCH, PUT or DELETE, so only these exact tools are reads. Left out on purpose
	// because they act or are unproven as reads: stripe_analytics (runs query jobs),
	// stripe_implementation_planner, atlas_company_formation, setup_recipient, send_stripe_feedback,
	// and the Treasury movers convert_currency, send_money and transfer_money.
	stripe: new Set([
		'stripe_api_search',
		'stripe_api_details',
		'stripe_api_read',
		'get_stripe_account_info',
		'get_balance_summary',
		'search_stripe_documentation',
	]),
	// Resend and Numina are curated by exact name (tool-levels-resend-numina.ts). Resend's names are
	// dashed, so no read prefix matches them; a tool outside the set is a write.
	resend: RESEND_READ_TOOLS,
	numina: NUMINA_READ_TOOLS,
	// Google's hosted Gmail server, the six reads it lists (live session, 13 Nov 2026). Curated, so a
	// tool Google adds later is a write (full) until it is listed here. create_draft is in DRAFT_TOOLS.
	gmail: new Set([
		'get_draft',
		'get_message',
		'get_thread',
		'list_drafts',
		'list_labels',
		'search_threads',
	]),
	// Dinero's hosted server and the tools our gateway answers itself, by exact name (./providers/dinero/tool-levels.ts).
	// Two of Dinero's names are CamelCase, which the name rules cannot read, so they are listed by hand.
	dinero: new Set(DINERO_READ_TOOLS),
	// Matched on the verb: LinkedIn tool names carry a per-identity prefix.
	'linkedin-unipile': new Set([
		'read_post_comments',
		'get_post_engagement',
		'list_conversations',
		'list_messages',
		'list_connections',
		'search_people',
		'get_profile',
		// Outreach reads. The writes beside them (withdraw_invitation, react_to_post,
		// send_inmail) are deliberately absent: outside this set a tool is a write.
		'list_sent_invitations',
		'list_user_posts',
		'get_company',
		'get_inmail_balance',
	]),
}

/**
 * Draft tools per provider, by exact name, never a prefix or a verb rule. A draft tool prepares
 * something a person checks in the product itself and cannot send, book or delete. A provider is
 * offered the Draft level only if it has at least one entry here (providerHasDraft). A tool that
 * is in neither READ_TOOLS nor here is full, so a missed name is refused to a Draft agent, never
 * opened by accident.
 */
const DRAFT_TOOLS: Record<string, ReadonlySet<string>> = {
	// create_draft only saves a draft in Gmail. gmail_send_email (served by Maskin, so not listed
	// here) is open to Draft too: its send gate lets a Draft agent send only what a person approved.
	gmail: new Set(['create_draft']),
	// A send tool is at Draft because the send gate (send-gate.ts) decides by level: Draft sends
	// only a draft a person approved, Full sends as given, so there is no second Draft form of
	// the tool. Every other write on these providers (a reaction, a delete, a withdrawn
	// invitation) stays full.
	slack: new Set(['slack_send_message', 'slack_update_message']),
	// Matched on the verb: LinkedIn tool names carry a per-identity prefix. Only tools that ask the
	// send gate are listed; every other write (delete_post, withdraw_invitation)
	// stays full.
	'linkedin-unipile': new Set([
		'publish_post',
		'comment_on_post',
		'reply_to_comment',
		'edit_post',
		'send_message',
		'reply',
		'send_connection_request',
	]),
	// Resend and Numina, by exact name (tool-levels-resend-numina.ts).
	...RESEND_NUMINA_DRAFT_TOOLS,
	// A purchase voucher draft, a receipt in the archive, and a group voucher with book false (the
	// gateway checks that argument, dineroCallRefusal). Everything else on Dinero is full.
	dinero: new Set(DINERO_DRAFT_TOOLS),
}

/**
 * The tools an agent's own Pause lets through, by exact name, never a prefix or a verb rule. Each
 * one only saves something a person checks: it posts, messages, sends and books nothing. This is
 * narrower than DRAFT_TOOLS on purpose: that map is the level that goes through the send gate, so
 * it also holds Slack and LinkedIn sends, which a Pause must refuse. A tool missing here is held.
 * Dinero is left out: its draft tools depend on an argument the resolver does not read.
 */
const PAUSE_SAVE_ONLY_TOOLS: Record<string, ReadonlySet<string>> = {
	gmail: new Set(['create_draft']),
	resend: new Set([
		'create-inbox-draft',
		'update-inbox-draft',
		'compose-broadcast',
		'compose-template',
		'create-template',
		'update-template',
	]),
	numina: new Set(['create_draft', 'update_draft']),
}

/** Whether a paused agent may still call this tool because it only saves a draft. */
export function savesOnlyDraft(provider: string, toolName: string): boolean {
	return (
		Object.hasOwn(PAUSE_SAVE_ONLY_TOOLS, provider) &&
		!!PAUSE_SAVE_ONLY_TOOLS[provider]?.has(toolName)
	)
}

/**
 * Whether the Draft level means anything for this provider. A custom server places its own tools,
 * so it passes serverHasDraft: true when one of them is placed at Draft.
 */
export function providerHasDraft(provider: string, serverHasDraft = false): boolean {
	if (serverHasDraft) return true
	return Object.hasOwn(DRAFT_TOOLS, provider) && (DRAFT_TOOLS[provider]?.size ?? 0) > 0
}

/**
 * Providers whose every tool only reads. Their servers send no annotations and their tool
 * names are not read verbs (keyword_ideas, domain_overview), so without this a read-only
 * agent could never use them.
 */
const ALL_READ_PROVIDERS: ReadonlySet<string> = new Set(['ubersuggest', 'deepdots'])

const READ_PREFIXES = [
	'get_',
	'list_',
	'search_',
	'read_',
	'fetch_',
	'find_',
	'query_',
	'describe_',
	'show_',
	'view_',
	'count_',
	'lookup_',
]

// Any of these anywhere in a name makes it a write, whatever it starts with
// ("get_or_create_label", "list_and_delete").
const WRITE_WORDS =
	/(^|[_\-.])(create|update|delete|remove|send|post|write|set|add|edit|merge|push|publish|reply|comment|invite|assign|archive|close|open|move|upload|approve|reject|cancel|submit|trigger|run|execute|revoke|grant|patch|put|insert|upsert|modify|rename|resolve|reopen|fork|star|unstar|follow|unfollow|subscribe|unsubscribe|react|join|leave|connect|disconnect)([_\-.]|$)/

/** Strips a fan-out prefix: `linkedin-acc-personal__publish_post` → `publish_post`. */
export function verbOf(toolName: string): string {
	const i = toolName.lastIndexOf('__')
	return i === -1 ? toolName : toolName.slice(i + 2)
}

/**
 * Business Central's hosted server (Microsoft docs read 24 Nov 2026, not yet checked against a live
 * tools/list). Its read tools are not read verbs: the operational ones are named List_<Entities>_PAG<id>
 * or _QRY<id> (a fixed configuration) and the rest are lowercase system tools. bc_actions_invoke
 * stays a write on purpose: in dynamic tool mode it runs a read and a write alike, and a Read agent
 * must not be able to reach the write side. So a Read agent can discover and describe in dynamic
 * mode and list wherever the customer's admin added pages, and a Read and write agent can invoke.
 * The customer's own configuration still decides what a write can do. Anything not named here is a write.
 */
const BUSINESS_CENTRAL_READ_TOOLS: ReadonlySet<string> = new Set([
	'list_companies',
	'list_environments',
	'bc_actions_search',
	'bc_actions_describe',
	'bc_data_find_tables',
	'bc_data_get_table_schema',
	'bc_data_get_table_relations',
	'bc_data_query',
])
const BUSINESS_CENTRAL_LIST_TOOL = /^List_[A-Za-z0-9_]+_(PAG|QRY)\d+$/

/** The read tools this code names for a provider, A to Z. Empty for a provider it does not curate. */
export function readToolNamesOf(provider: string): string[] {
	return [...(READ_TOOLS[provider] ?? [])].sort((a, b) => a.localeCompare(b))
}

export function classifyTool(
	provider: string,
	toolName: string,
	annotations?: ToolAnnotationsLike | null,
): ToolKind {
	if (provider === 'business-central') {
		if (annotations?.destructiveHint === true) return 'write'
		return BUSINESS_CENTRAL_READ_TOOLS.has(toolName) || BUSINESS_CENTRAL_LIST_TOOL.test(toolName)
			? 'read'
			: 'write'
	}
	const curated = READ_TOOLS[provider]
	if (curated) {
		// Our own providers are fully curated: a tool outside the set is a write, and
		// no annotation or name can talk it into being a read.
		return curated.has(toolName) || curated.has(verbOf(toolName)) ? 'read' : 'write'
	}
	if (ALL_READ_PROVIDERS.has(provider)) return 'read'
	if (annotations?.destructiveHint === true) return 'write'
	if (annotations?.readOnlyHint === true) return 'read'
	const verb = verbOf(toolName).toLowerCase()
	if (WRITE_WORDS.test(verb)) return 'write'
	return READ_PREFIXES.some((p) => verb.startsWith(p)) ? 'read' : 'write'
}

/**
 * The level a tool needs: read, draft or full. A read stays a read whatever DRAFT_TOOLS says, and
 * only an exact name in DRAFT_TOOLS is a draft, so no annotation or name can make a tool a draft.
 */
export function classifyLevel(
	provider: string,
	toolName: string,
	annotations?: ToolAnnotationsLike | null,
): ToolLevel {
	if (classifyTool(provider, toolName, annotations) === 'read') return 'read'
	const draft = DRAFT_TOOLS[provider]
	return draft && (draft.has(toolName) || draft.has(verbOf(toolName))) ? 'draft' : 'full'
}

// ── PostHog exec ─────────────────────────────────────────────────────────

/**
 * PostHog's hosted MCP serves one tool, `exec`, that takes a CLI-style command. Its name
 * says nothing, so classifying the name alone refuses every Read agent. The read/write
 * decision lives in the command, so this one tool is judged per call. Exact match on
 * both parts: no trimming, no case folding, no other provider, no other tool name.
 */
export function isCommandGated(provider: string, toolName: string): boolean {
	return provider === 'posthog' && toolName === 'exec'
}

export interface CallVerdict {
	kind: ToolKind
	level: ToolLevel
	/** The inner tool of a `call`, once its name parsed. Never the json input. */
	innerTool?: string
}

const EXEC_MAX_COMMAND_CHARS = 100_000
const EXEC_DISCOVERY = new Set(['help', 'tools', 'search', 'info', 'schema', 'learn'])
const EXEC_DISCOVERY_TAIL = /^[A-Za-z0-9 -]*$/
// Control characters other than tab, plus the Unicode line separators.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const EXEC_FORBIDDEN_CHARS = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/
const EXEC_TOOL_NAME = /^[a-z0-9][a-z0-9-]*$/

/**
 * Inner PostHog tools that read although a write word is in their name ("execute", "run"),
 * checked before the token rules. Exact names from PostHog's own tool list, never a prefix.
 * Without these the main read path (SQL, dashboards) would be refused as a write.
 */
const POSTHOG_READ_TOOLS: ReadonlySet<string> = new Set([
	'execute-sql',
	'data-catalog-metric-run',
	'dashboard-insights-run',
	'dashboard-widgets-run',
])

/** Named like a read, but PostHog does not mark it read-only (it starts a generation job). */
const POSTHOG_WRITE_TOOLS: ReadonlySet<string> = new Set(['workflows-data-suggestions-list'])

const POSTHOG_READ_TOKENS: ReadonlySet<string> = new Set([
	'get',
	'list',
	'retrieve',
	'query',
	'search',
	'read',
	'describe',
	'count',
	'schema',
	'info',
	'results',
	'stats',
])

// PostHog's own mutating words, on top of WRITE_WORDS.
const POSTHOG_WRITE_TOKENS: ReadonlySet<string> = new Set([
	'reset',
	'enable',
	'disable',
	'toggle',
	'duplicate',
	'copy',
	'clone',
	'import',
	'export',
	'regenerate',
	'rotate',
	'restart',
	'pause',
	'resume',
	'launch',
	'ship',
	'end',
	'stop',
	'start',
	'schedule',
	'bulk',
	'sync',
	'backfill',
	'mark',
	'dismiss',
	'snooze',
	'save',
	'feedback',
	'activate',
	'deactivate',
	'rename',
])

/** Verdict for one inner PostHog tool name: the curated sets, then the token rules. */
export function classifyPosthogInnerTool(name: string): ToolKind {
	if (POSTHOG_WRITE_TOOLS.has(name)) return 'write'
	if (POSTHOG_READ_TOOLS.has(name)) return 'read'
	const tokens = name.split('-')
	if (tokens.some((t) => POSTHOG_WRITE_TOKENS.has(t) || WRITE_WORDS.test(t))) return 'write'
	return tokens.some((t) => POSTHOG_READ_TOKENS.has(t)) ? 'read' : 'write'
}

/** True when the whole text parses as exactly one JSON value. */
function isOneJsonValue(text: string): boolean {
	try {
		JSON.parse(text)
		return true
	} catch {
		return false
	}
}

/**
 * Judges the `command` of a PostHog exec call. Fail closed: anything that does not match
 * the grammar exactly is a write. Case sensitive.
 *   - discovery (help, tools, search, info, schema, learn): letters, digits, spaces and
 *     hyphens only after the command word;
 *   - call [--json] <tool> [one JSON value]: --confirm or any other flag is a write, and
 *     so is anything after the tool name that is not exactly one JSON value, which is
 *     what closes "call a {} ; call b {}".
 * The json input is parsed to prove it is one value and is never inspected.
 */
export function classifyPosthogCommand(command: unknown): CallVerdict {
	const refused: CallVerdict = { kind: 'write', level: 'full' }
	if (typeof command !== 'string') return refused
	if (command.length > EXEC_MAX_COMMAND_CHARS || EXEC_FORBIDDEN_CHARS.test(command)) return refused
	const word = /^[a-z]+/.exec(command)?.[0]
	if (!word) return refused
	const rest = command.slice(word.length)
	if (EXEC_DISCOVERY.has(word)) {
		return EXEC_DISCOVERY_TAIL.test(rest) ? { kind: 'read', level: 'read' } : refused
	}
	if (word !== 'call') return refused

	let tail = rest
	for (;;) {
		const m = /^[ \t]+(\S+)/.exec(tail)
		const name = m?.[1]
		if (!m || name === undefined) return refused
		tail = tail.slice(m[0].length)
		if (name === '--json') continue
		if (!EXEC_TOOL_NAME.test(name)) return refused
		const innerTool = name.slice(0, 100)
		const input = tail.replace(/^[ \t]+|[ \t]+$/g, '')
		if (input !== '' && !isOneJsonValue(input)) return { kind: 'write', level: 'full', innerTool }
		const kind = classifyPosthogInnerTool(name)
		return { kind, level: kind === 'read' ? 'read' : 'full', innerTool }
	}
}

/**
 * Like classifyTool, for a call whose arguments decide the verdict. Only PostHog exec is
 * judged by its command, and before any annotation, so a hint from the server cannot make
 * it a read. Every other provider and tool name is classifyTool, unchanged.
 */
export function classifyCall(
	provider: string,
	toolName: string,
	args: unknown,
	annotations?: ToolAnnotationsLike | null,
): CallVerdict {
	if (!isCommandGated(provider, toolName)) {
		return {
			kind: classifyTool(provider, toolName, annotations),
			level: classifyLevel(provider, toolName, annotations),
		}
	}
	const command =
		args && typeof args === 'object' ? (args as { command?: unknown }).command : undefined
	return classifyPosthogCommand(command)
}
