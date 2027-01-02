export const queryKeys = {
	oauthGrants: {
		all: () => ['oauthGrants'] as const,
	},
	account: {
		deletionPreview: (deleteSoleWorkspaces: boolean) =>
			['account', 'deletion-preview', { deleteSoleWorkspaces }] as const,
	},
	webPush: {
		config: () => ['web-push', 'config'] as const,
	},
	search: {
		results: (workspaceId: string, params?: Record<string, unknown>) =>
			['search', workspaceId, 'results', params] as const,
	},
	objects: {
		all: (workspaceId: string) => ['objects', workspaceId] as const,
		list: (workspaceId: string, filters?: Record<string, unknown>) =>
			['objects', workspaceId, 'list', filters] as const,
		listPrefix: (workspaceId: string) => ['objects', workspaceId, 'list'] as const,
		listInfinite: (workspaceId: string, filters?: Record<string, unknown>) =>
			['objects', workspaceId, 'listInfinite', filters] as const,
		listInfinitePrefix: (workspaceId: string) => ['objects', workspaceId, 'listInfinite'] as const,
		search: (workspaceId: string, params?: Record<string, unknown>) =>
			['objects', workspaceId, 'search', params] as const,
		facets: (workspaceId: string, filters?: Record<string, unknown>) =>
			['objects', workspaceId, 'facets', filters] as const,
		groupPage: (workspaceId: string, filters?: Record<string, unknown>) =>
			['objects', workspaceId, 'groupPage', filters] as const,
		groupPagePrefix: (workspaceId: string) => ['objects', workspaceId, 'groupPage'] as const,
		board: (workspaceId: string, filters?: Record<string, unknown>) =>
			['objects', workspaceId, 'board', filters] as const,
		boardPrefix: (workspaceId: string) => ['objects', workspaceId, 'board'] as const,
		detail: (id: string) => ['objects', 'detail', id] as const,
		graph: (id: string) => ['objects', 'graph', id] as const,
		sessionActivity: (id: string) => ['objects', 'session-activity', id] as const,
		references: (id: string) => ['objects', 'references', id] as const,
	},
	bets: {
		all: (workspaceId: string) => ['bets', workspaceId] as const,
	},
	conversations: {
		all: (workspaceId: string) => ['conversations', workspaceId] as const,
		listInfinite: (workspaceId: string, filters?: Record<string, unknown>) =>
			['conversations', workspaceId, 'listInfinite', filters] as const,
		listInfinitePrefix: (workspaceId: string) =>
			['conversations', workspaceId, 'listInfinite'] as const,
		detail: (id: string) => ['conversations', 'detail', id] as const,
		messages: (id: string, filters?: Record<string, unknown>) =>
			['conversations', 'detail', id, 'messages', filters] as const,
		messagesPrefix: (id: string) => ['conversations', 'detail', id, 'messages'] as const,
		// Sits under messagesPrefix, so the conversation SSE invalidation refreshes it too.
		threadMessages: (id: string, rootId: number) =>
			['conversations', 'detail', id, 'messages', { thread_root_id: rootId }] as const,
		// With a chat id the key sits under the plain one, so invalidating the plain key refreshes both.
		replyThreads: (workspaceId: string, conversationId?: string) =>
			conversationId
				? (['conversations', workspaceId, 'replyThreads', conversationId] as const)
				: (['conversations', workspaceId, 'replyThreads'] as const),
		unreadCount: (workspaceId: string) => ['conversations', workspaceId, 'unreadCount'] as const,
	},
	actors: {
		all: (workspaceId?: string) => ['actors', workspaceId] as const,
		detail: (id: string) => ['actors', 'detail', id] as const,
		// Not under all(): refreshing the list must not rerun a recheck that already answered.
		recheck: (workspaceId: string, actorId: string) =>
			['actor-recheck', workspaceId, actorId] as const,
	},
	desktops: {
		all: (workspaceId: string) => ['desktops', workspaceId] as const,
	},
	workspaces: {
		all: () => ['workspaces'] as const,
		detail: (id: string) => ['workspaces', 'detail', id] as const,
		members: (id: string) => ['workspaces', id, 'members'] as const,
		deletionPreview: (id: string) => ['workspaces', id, 'deletion-preview'] as const,
	},
	invites: {
		list: (workspaceId: string) => ['invites', workspaceId] as const,
	},
	relationships: {
		all: (workspaceId: string) => ['relationships', workspaceId] as const,
		byObject: (workspaceId: string, objectId: string) =>
			['relationships', workspaceId, 'object', objectId] as const,
	},
	// Changes an agent asked for on a locked agent or trigger, waiting for a person.
	pendingItemChanges: {
		all: (workspaceId: string) => ['pending-item-changes', workspaceId] as const,
		forItem: (workspaceId: string, kind: string, id: string) =>
			['pending-item-changes', workspaceId, 'item', kind, id] as const,
		count: (workspaceId: string, kind: string) =>
			['pending-item-changes', workspaceId, 'count', kind] as const,
	},
	triggers: {
		all: (workspaceId: string) => ['triggers', workspaceId] as const,
		detail: (id: string) => ['triggers', 'detail', id] as const,
		models: (workspaceId: string) => ['triggers', workspaceId, 'models'] as const,
	},
	loops: {
		all: (workspaceId: string) => ['loops', workspaceId] as const,
		/** One flow. With `period` (see lib/flow-period), the flow as counted for that period; invalidating the key without it covers every period. */
		detail: (workspaceId: string, loopId: string, period?: string) =>
			period === undefined
				? (['loops', workspaceId, 'detail', loopId] as const)
				: (['loops', workspaceId, 'detail', loopId, period] as const),
		activity: (workspaceId: string, loopId: string) =>
			['loops', workspaceId, 'activity', loopId] as const,
	},
	dineroReview: {
		log: (workspaceId: string, from: string, to: string) =>
			['dinero-review', workspaceId, from, to] as const,
		vatReport: (workspaceId: string, from: string, to: string) =>
			['dinero-review', workspaceId, 'vat-report', from, to] as const,
		vatCheckNote: (workspaceId: string, from: string, to: string) =>
			['dinero-review', workspaceId, 'vat-check-note', from, to] as const,
		all: (workspaceId: string) => ['dinero-review', workspaceId] as const,
	},
	integrations: {
		all: (workspaceId: string) => ['integrations', workspaceId] as const,
		providers: () => ['integrations', 'providers'] as const,
		// Nested under all(), so every invalidation of the integration list (a grant, a connect,
		// a disconnect, an SSE event) refreshes what each agent can use as well.
		agentAccess: (workspaceId: string, actorId: string) =>
			['integrations', workspaceId, 'agent-access', actorId] as const,
		readme: (workspaceId: string, integrationId: string) =>
			['integrations', workspaceId, integrationId, 'readme'] as const,
		auditLog: (workspaceId: string, integrationId: string) =>
			['integrations', workspaceId, integrationId, 'audit-log'] as const,
		oauthApp: (workspaceId: string, provider: string) =>
			['integrations', workspaceId, 'oauth-app', provider] as const,
		githubLinkable: (workspaceId: string) =>
			['integrations', workspaceId, 'github', 'linkable'] as const,
		githubPendingSelection: (workspaceId: string, integrationId: string) =>
			['integrations', workspaceId, 'github', 'pending-selection', integrationId] as const,
		slackConversations: (integrationId: string, types: string[]) =>
			['integrations', integrationId, 'slack', 'conversations', [...types].sort()] as const,
		slackUsers: (integrationId: string) =>
			['integrations', integrationId, 'slack', 'users'] as const,
		driveWatches: (workspaceId: string) =>
			['integrations', workspaceId, 'google-drive', 'watched-folders'] as const,
		linkedinIdentities: (workspaceId: string) =>
			['integrations', workspaceId, 'linkedin-unipile', 'identities'] as const,
	},
	notifications: {
		all: (workspaceId: string) => ['notifications', workspaceId] as const,
		list: (workspaceId: string, filters?: Record<string, unknown>) =>
			['notifications', workspaceId, 'list', filters] as const,
		detail: (id: string) => ['notifications', 'detail', id] as const,
	},
	notificationPreferences: { me: ['notification-preferences'] as const },
	skills: {
		all: (actorId: string) => ['skills', actorId] as const,
		detail: (actorId: string, skillName: string) => ['skills', actorId, skillName] as const,
	},
	extensions: {
		all: (workspaceId: string) => ['extensions', workspaceId] as const,
		detail: (workspaceId: string, id: string) => ['extensions', workspaceId, id] as const,
		deliveries: (workspaceId: string, id: string) =>
			['extensions', workspaceId, id, 'deliveries'] as const,
		recipes: (workspaceId: string) => ['extensions', workspaceId, 'recipes'] as const,
		attempted: (workspaceId: string, id: string) =>
			['extensions', workspaceId, id, 'attempted'] as const,
	},
	workspaceSkills: {
		all: (workspaceId: string) => ['workspace-skills', workspaceId] as const,
		detail: (workspaceId: string, name: string) => ['workspace-skills', workspaceId, name] as const,
		files: (workspaceId: string, skillId: string) =>
			['workspace-skills', workspaceId, 'files', skillId] as const,
	},
	agentSkillAttachments: {
		all: (actorId: string) => ['agent-skill-attachments', actorId] as const,
	},
	sessions: {
		all: (workspaceId: string) => ['sessions', workspaceId] as const,
		detail: (id: string) => ['sessions', 'detail', id] as const,
		logs: (sessionId: string) => ['sessions', sessionId, 'logs'] as const,
		byActor: (workspaceId: string, actorId: string) =>
			['sessions', workspaceId, 'actor', actorId, 'running'] as const,
		byActorAll: (workspaceId: string, actorId: string) =>
			['sessions', workspaceId, 'actor', actorId, 'all'] as const,
		byActorAllInfinite: (workspaceId: string, actorId: string) =>
			['sessions', workspaceId, 'actor', actorId, 'all', 'infinite'] as const,
		byMentionObject: (workspaceId: string, objectId: string) =>
			['sessions', workspaceId, 'mention-object', objectId] as const,
		byConversation: (workspaceId: string, conversationId: string) =>
			['sessions', workspaceId, 'conversation', conversationId] as const,
		firstOutput: (workspaceId: string, sessionId: string) =>
			['sessions', workspaceId, 'first-output', sessionId] as const,
		stats: (workspaceId: string) => ['sessions', workspaceId, 'stats'] as const,
		active: (workspaceId: string) => ['sessions', workspaceId, 'active'] as const,
		usage: (
			workspaceId: string,
			actorId: string,
			range: { from: string; to: string; bucket: string },
		) => ['sessions', workspaceId, 'actor', actorId, 'usage', range] as const,
	},
	events: {
		history: (workspaceId: string, filters?: Record<string, unknown>) =>
			['events', workspaceId, 'history', filters] as const,
		byEntity: (entityId: string) => ['events', 'entity', entityId] as const,
	},
	imports: {
		all: (workspaceId: string) => ['imports', workspaceId] as const,
		detail: (id: string) => ['imports', 'detail', id] as const,
	},
	files: {
		all: (workspaceId: string) => ['files', workspaceId] as const,
		detail: (workspaceId: string, id: string) => ['files', workspaceId, 'detail', id] as const,
		tags: (workspaceId: string) => ['files', workspaceId, 'tags'] as const,
	},
	fileComments: {
		all: (workspaceId: string, fileId: string) => ['file-comments', workspaceId, fileId] as const,
	},
	fileRoundReceivers: {
		byFile: (workspaceId: string, fileId: string) =>
			['file-round-receivers', workspaceId, fileId] as const,
	},
	fileProposals: {
		open: (workspaceId: string, fileId: string) =>
			['file-proposals', workspaceId, fileId, 'open'] as const,
	},
	attachingObjects: {
		byFile: (workspaceId: string, fileId: string) =>
			['attaching-objects', workspaceId, fileId] as const,
	},
	claudeOauth: {
		status: (workspaceId: string) => ['claude-oauth', workspaceId, 'status'] as const,
	},
	briefing: {
		current: (workspaceId: string) => ['briefing', workspaceId] as const,
		spoken: (workspaceId: string) => ['briefing', workspaceId, 'spoken'] as const,
	},
	billing: {
		all: (workspaceId: string) => ['billing', workspaceId] as const,
		usage: (workspaceId: string) => ['billing', workspaceId, 'usage'] as const,
		usageBreakdown: (workspaceId: string) => ['billing', workspaceId, 'usage-breakdown'] as const,
		dailyBudget: (workspaceId: string) => ['billing', workspaceId, 'daily-budget'] as const,
	},
	gateRecords: {
		list: (workspaceId: string, nobodyWatching: boolean) =>
			['gate-records', workspaceId, 'list', nobodyWatching] as const,
		why: (workspaceId: string, entityId: string) =>
			['gate-records', workspaceId, 'why', entityId] as const,
		replay: (workspaceId: string, eventId: number) =>
			['gate-records', workspaceId, 'replay', eventId] as const,
	},
	mandates: {
		grantsPage: (workspaceId: string) => ['mandates', workspaceId, 'grants-page'] as const,
		whoMay: (workspaceId: string, thingId: string) =>
			['mandates', workspaceId, 'who-may', thingId] as const,
		protections: (workspaceId: string) => ['mandates', workspaceId, 'protections'] as const,
		heldActions: (workspaceId: string) => ['mandates', workspaceId, 'held-actions'] as const,
		activityToday: (workspaceId: string, agentId: string) =>
			['mandates', workspaceId, 'activity-today', agentId] as const,
		overview: (workspaceId: string) => ['mandates', workspaceId, 'overview'] as const,
		preview: (workspaceId: string, body: unknown) =>
			['mandates', workspaceId, 'preview', body] as const,
	},
	forYou: {
		list: (workspaceId: string) => ['for-you', workspaceId] as const,
	},
	subscriptions: {
		subscribers: (entityType: string, entityId: string) =>
			['subscriptions', 'subscribers', entityType, entityId] as const,
		unread: (workspaceId: string, entityType?: string, includeRecentlyRead?: boolean) =>
			[
				'subscriptions',
				'unread',
				workspaceId,
				entityType ?? 'all',
				includeRecentlyRead ? 'with-recent' : 'unread-only',
			] as const,
	},
	userDisplaySettings: {
		list: (workspaceId: string) => ['user-display-settings', workspaceId, 'list'] as const,
		detail: (workspaceId: string, objectType: string) =>
			['user-display-settings', workspaceId, 'detail', objectType] as const,
	},
	marketplaceItems: {
		installed: (workspaceId: string) => ['marketplace-items', workspaceId, 'installed'] as const,
	},
	marketplaceLoops: {
		list: (filters?: { type?: string; use_case?: string; q?: string }) =>
			['marketplace-loops', 'list', filters ?? {}] as const,
		detail: (id: string) => ['marketplace-loops', 'detail', id] as const,
	},
	receiptIntake: {
		detail: (workspaceId: string, loopId: string) =>
			['receipt-intake', workspaceId, loopId] as const,
	},
	installedLoops: {
		all: (workspaceId: string) => ['installed-loops', workspaceId] as const,
		list: (workspaceId: string) => ['installed-loops', workspaceId, 'list'] as const,
	},
	githubLinks: {
		detail: (workspaceId: string, ref: string) => ['github-links', workspaceId, ref] as const,
	},
	trash: {
		all: (workspaceId: string) => ['trash', workspaceId] as const,
		list: (workspaceId: string) => ['trash', workspaceId, 'list'] as const,
	},
} as const

/**
 * Filter for the file queries that can gain a newly created file: the all-files list, name
 * searches and the tag counts. Lookups by id and a file's own detail are left out, because a
 * new file cannot change a file already on screen.
 */
export function canGainNewFile({ queryKey }: { queryKey: readonly unknown[] }) {
	const kind = queryKey[2]
	if (kind === 'all' || kind === 'tags') return true
	if (kind !== 'list') return false
	const params = queryKey[3] as { ids?: string[] } | undefined
	return params?.ids === undefined
}
