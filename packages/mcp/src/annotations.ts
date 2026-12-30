/**
 * Title and behaviour annotations for the platform MCP tools.
 *
 * The registerAppTool wrapper in server.ts looks each tool up here by name and
 * adds `title` and `annotations` to its definition, so every client sees them in
 * tools/list. They are hints for the client (labels, permission prompts), not
 * enforcement.
 *
 * Extension tools are registered as `${ext.id}_${tool.name}` at runtime. They are
 * dynamic and have no row here, on purpose: a row would make assertNotHeldByPilot
 * (server.ts) treat them as classified. They get the title and annotations from
 * extensionToolTitle and EXTENSION_TOOL_ANNOTATIONS at the end of this file instead.
 *
 * This table is deliberately separate from READ_TOOL_NAMES (read-error.ts) and
 * MUTATION_TOOL_KINDS (telemetry.ts). READ_TOOL_NAMES also decides whether a
 * thrown handler error becomes a structured error response or is re-thrown, so
 * it must not be edited or derived from to add a label. surface-pin.test.ts keeps
 * all three in step: every registered tool has a row, every row is a registered
 * tool, and no MUTATION_TOOL_KINDS tool is read-only.
 */

export interface ToolAnnotationEntry {
	title: string
	readOnlyHint: boolean
	destructiveHint: boolean
	idempotentHint: boolean
	openWorldHint: boolean
}

/**
 * Tools that only read. Not READ_TOOL_NAMES: the tools at the end read without being
 * in that set (they keep re-throwing on error).
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
	'get_objects',
	'list_objects',
	'search_objects',
	'list_relationships',
	'list_actors',
	'get_actor',
	'list_workspaces',
	'get_workspace_schema',
	'list_workspace_skills',
	'get_workspace_skill',
	'list_files',
	'get_file',
	'get_events',
	'get_comments',
	'list_triggers',
	'get_trigger',
	'list_loops',
	'get_loop',
	'query_data',
	'get_daily_digest',
	'list_work',
	'get_work',
	'list_unread',
	'list_sessions',
	'get_session',
	'list_integrations',
	'list_integration_providers',
	'get_integration_readme',
	'list_extensions',
	'list_marketplace',
	'get_session_logs',
	'traverse_graph',
	'get_conversation',
	'list_chats',
	'list_conversation_messages',
	'get_session_activity',
	'get_chat_activity',
	'list_notifications',
	'list_for_you',
	'list_keychain_credentials',
	'desktop_list_ports',
	'desktop_settings',
	'list_file_tags',
	'gmail_search_mail',
	'gmail_read_thread',
	'google_calendar_list_calendars',
	'google_calendar_list_events',
])

interface Row {
	title: string
	idempotent: boolean
	openWorld: boolean
}

function row(title: string, flags: { idempotent?: true; openWorld?: true } = {}): Row {
	return {
		title,
		idempotent: flags.idempotent ?? false,
		openWorld: flags.openWorld ?? false,
	}
}

// destructiveHint is not a row flag: Claude's directory asks for it on every tool that modifies or deletes
// data, so it is true for every tool that is not read-only (see TOOL_ANNOTATIONS below).
// idempotent: update_*, delete_*, pause_session, mark_read.
// openWorld: create_sub_chat and create_chat (start an agent), the integration tools, and the two tools that
// send a message out (gmail_send_email, resend_send_email, approve_object_draft, approve_draft_from_chat).
const ROWS: Record<string, Row> = {
	// Objects + relationships
	create_objects: row('Create objects'),
	get_objects: row('Get objects'),
	update_objects: row('Update objects', { idempotent: true }),
	delete_object: row('Delete object', { idempotent: true }),
	bulk_update_objects: row('Bulk update objects'),
	set_next_step: row('Set next step'),
	schedule_next_step: row('Schedule next step'),
	update_next_step: row('Update next step', { idempotent: true }),
	record_go_ahead: row('Record go-ahead'),
	report_work: row('Report work', { idempotent: true }),
	take_back_go_ahead: row('Take back go-ahead'),
	skip_done_when: row('Skip done-when list'),
	list_objects: row('List objects'),
	search_objects: row('Search objects'),
	create_relationship: row('Create relationship'),
	list_relationships: row('List relationships'),
	traverse_graph: row('Traverse graph'),
	delete_relationship: row('Delete relationship', { idempotent: true }),
	// Actors
	create_actor: row('Create actor'),
	list_actors: row('List actors'),
	get_actor: row('Get actor'),
	delete_agent: row('Delete agent', { idempotent: true }),
	update_actor: row('Update actor', { idempotent: true }),
	// Workspaces
	create_workspace: row('Create workspace'),
	update_workspace: row('Update workspace', { idempotent: true }),
	list_workspaces: row('List workspaces'),
	get_workspace_schema: row('Get workspace schema'),
	create_workspace_field: row('Create workspace field'),
	update_workspace_field: row('Update workspace field', { idempotent: true }),
	delete_workspace_field: row('Delete workspace field', { idempotent: true }),
	// Workspace skills
	list_workspace_skills: row('List workspace skills'),
	get_workspace_skill: row('Get workspace skill'),
	create_workspace_skill: row('Create workspace skill'),
	update_workspace_skill: row('Update workspace skill', { idempotent: true }),
	delete_workspace_skill: row('Delete workspace skill', { idempotent: true }),
	// Files
	create_file: row('Create file'),
	list_files: row('List files'),
	list_file_tags: row('List file tags'),
	rename_file_tag: row('Rename file tag'),
	merge_file_tags: row('Merge file tags'),
	get_file: row('Get file'),
	// Not openWorld: that set is pinned (surface-pin.test.ts) to tools that start an agent, reach an
	// integration or send mail. This one spends plan usage on Maskin's own speech provider.
	transcribe_file: row('Transcribe file'),
	// Not openWorld: the register answer comes from Maskin's own server, and the surface pin is for tools that reach outside.
	find_firms: row('Find firms'),
	get_firm: row('Get firm'),
	update_file: row('Update file', { idempotent: true }),
	propose_file_changes: row('Propose file changes'),
	delete_file: row('Delete file', { idempotent: true }),
	// Events + comments + conversations
	get_events: row('Get events'),
	get_comments: row('Get comments'),
	create_comment: row('Create comment'),
	get_conversation: row('Get conversation'),
	list_chats: row('List chats'),
	archive_chat: row('Archive chat'),
	list_conversation_messages: row('List conversation messages'),
	post_conversation_message: row('Post conversation message'),
	create_chat: row('Create chat', { openWorld: true }),
	add_chat_participant: row('Add chat participant'),
	remove_chat_participant: row('Remove chat participant'),
	get_chat_activity: row('Get chat activity'),
	stop_chat_agent: row('Stop chat agent'),
	// Triggers
	create_trigger: row('Create trigger'),
	list_triggers: row('List triggers'),
	get_trigger: row('Get trigger'),
	update_trigger: row('Update trigger', { idempotent: true }),
	delete_trigger: row('Delete trigger', { idempotent: true }),
	// Loops
	create_loop: row('Create loop'),
	update_loop: row('Update loop', { idempotent: true }),
	list_loops: row('List loops'),
	get_loop: row('Get loop'),
	fork_loop: row('Fork loop'),
	set_loop_view: row('Set loop view', { idempotent: true }),
	query_data: row('Query data'),
	delete_loop: row('Delete loop', { idempotent: true }),
	// Subscriptions
	mark_read: row('Mark read', { idempotent: true }),
	list_unread: row('List unread'),
	get_daily_digest: row('Get daily digest'),
	list_work: row('List work'),
	get_work: row('Get work'),
	// Sessions
	create_sub_chat: row('Create sub-chat', { openWorld: true }),
	list_sessions: row('List sessions'),
	get_session: row('Get session'),
	get_session_logs: row('Get session logs'),
	stop_session: row('Stop session'),
	pause_session: row('Pause session', { idempotent: true }),
	resume_session: row('Resume session'),
	send_session_message: row('Send session message'),
	ask_user_question: row('Ask user question'),
	// Integrations
	list_integrations: row('List integrations', { openWorld: true }),
	list_integration_providers: row('List integration providers', { openWorld: true }),
	get_integration_readme: row('Get integration readme', { openWorld: true }),
	connect_integration: row('Connect integration', { openWorld: true }),
	disconnect_integration: row('Disconnect integration', { openWorld: true }),
	// Extensions
	list_extensions: row('List extensions'),
	create_extension: row('Create extension'),
	update_extension: row('Update extension', { idempotent: true }),
	delete_extension: row('Delete extension', { idempotent: true }),
	// Notifications
	create_notification: row('Create notification'),
	list_notifications: row('List notifications'),
	list_for_you: row('List For You'),
	withdraw_decision_card: row('Withdraw decision card', { idempotent: true }),
	update_notification: row('Update notification', { idempotent: true }),
	// Session activity, drafts, mail and access
	get_session_activity: row('Get session activity'),
	approve_draft_from_chat: row('Approve draft from chat', { openWorld: true }),
	reject_draft_from_chat: row('Reject draft from chat'),
	approve_object_draft: row('Approve object draft', { openWorld: true }),
	submit_check_result: row('Submit check result'),
	gmail_send_email: row('Send Gmail email', { openWorld: true }),
	gmail_save_attachment: row('Save Gmail attachment', { openWorld: true }),
	gmail_search_mail: row('Search Gmail', { openWorld: true }),
	gmail_read_thread: row('Read Gmail thread', { openWorld: true }),
	gmail_change_labels: row('Archive or label Gmail thread', { openWorld: true }),
	register_end_state: row('Register end state'),
	gmail_archive_threads: row('Archive Gmail threads', { openWorld: true }),
	google_calendar_list_calendars: row('List calendars', { openWorld: true }),
	google_calendar_list_events: row('List calendar events', { openWorld: true }),
	resend_send_email: row('Send Resend email', { openWorld: true }),
	update_integration_access: row('Update integration access', {
		idempotent: true,
		openWorld: true,
	}),
	// Keychain + chat cards
	request_keychain_credential: row('Request keychain credential'),
	list_keychain_credentials: row('List keychain credentials'),
	request_keychain_access: row('Request keychain access'),
	request_integration_access: row('Request integration access'),
	request_integration_owner: row('Request integration owner'),
	add_mcp_server: row('Add MCP server'),
	show_computer: row('Show computer'),
	// Workspace desktop
	desktop_screenshot: row('Desktop screenshot'),
	desktop_click: row('Desktop click'),
	desktop_move: row('Desktop move'),
	desktop_drag: row('Desktop drag'),
	desktop_scroll: row('Desktop scroll'),
	desktop_type: row('Desktop type'),
	desktop_key: row('Desktop key'),
	desktop_attach_file: row('Desktop attach file'),
	desktop_run: row('Desktop run command'),
	desktop_put_file: row('Desktop put file'),
	desktop_apply_settings: row('Desktop apply settings'),
	desktop_recreate: row('Desktop recreate'),
	desktop_settings: row('Desktop settings'),
	desktop_save_file: row('Desktop save file'),
	desktop_expose_port: row('Desktop expose port'),
	desktop_list_ports: row('Desktop list ports'),
	desktop_close_port: row('Desktop close port'),
	// Setup
	list_marketplace: row('List marketplace'),
	install_loop: row('Install loop'),
}

export const TOOL_ANNOTATIONS: Readonly<Record<string, ToolAnnotationEntry>> = Object.freeze(
	Object.fromEntries(
		Object.entries(ROWS).map(([name, r]) => [
			name,
			{
				title: r.title,
				readOnlyHint: READ_ONLY_TOOLS.has(name),
				destructiveHint: !READ_ONLY_TOOLS.has(name),
				idempotentHint: r.idempotent,
				openWorldHint: r.openWorld,
			},
		]),
	),
)

/**
 * Plain title for an extension tool, from its own name: "create_contact" is "Create contact".
 * The extension id prefix is left off, the same way the platform rows above read.
 */
export function extensionToolTitle(toolName: string): string {
	const [first, ...rest] = toolName.split(/[_\-\s]+/).filter(Boolean)
	if (first === undefined) return toolName
	return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(' ')
}

/**
 * Annotations every extension tool carries. Unmarked means write everywhere else in our code, so
 * the default is the changes-data label: not read-only, and destructiveHint true, which is the hint
 * Claude's directory asks for on a tool that modifies data. Nothing an extension says about itself
 * lowers it.
 */
export const EXTENSION_TOOL_ANNOTATIONS: Readonly<Omit<ToolAnnotationEntry, 'title'>> =
	Object.freeze({
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: false,
		openWorldHint: false,
	})
