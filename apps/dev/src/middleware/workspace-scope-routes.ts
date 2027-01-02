/**
 * Which workspace a request with no X-Workspace-Id belongs to (bet: Database-level tenant
 * isolation, step 2). Every route of the app is in exactly one of three groups, and
 * __tests__/integration/tenant-isolation-routes.test.ts fails when a route is in none:
 *
 *  1. It declares the X-Workspace-Id header. The middleware scopes it from the header.
 *  2. It names a resource in its path (RESOURCE_ROUTES). The middleware looks up the resource's
 *     workspace on the system connection, checks the caller is a member, then runs the request in
 *     that workspace's scoped transaction. A caller who is not a member runs scoped to no
 *     workspace, so the database shows them nothing.
 *  3. It stays on the system (owner) connection (OWNER_ROUTES), each group with its reason. The
 *     reasons are copied into docs/runbooks/tenant-isolation.md.
 */

/**
 * Tables a path id can be looked up in. Each has a workspace_id column. 'workspaces' means the
 * id in the path is the workspace itself.
 */
export type ResourceTable =
	| 'workspaces'
	| 'objects'
	| 'held_sends'
	| 'triggers'
	| 'trash'
	| 'notifications'
	| 'files'
	| 'file_uploads'
	| 'installed_loops'
	| 'mandates'
	| 'workspace_invitations'
	| 'work_items'

export type ResourceRule = {
	/** Path with `:name` for the parameter that holds the id. Matched from the start of the path. */
	pattern: string
	/** The parameter name in the pattern that holds the id. */
	param: string
	table: ResourceTable
	/** Tried when the id is not in `table`: the path id may name either of two kinds of resource. */
	alsoTable?: ResourceTable
}

/** Most specific first: the first rule that matches wins. */
export const RESOURCE_ROUTES: ResourceRule[] = [
	{ pattern: '/api/files/uploads/:id', param: 'id', table: 'file_uploads' },
	{ pattern: '/api/files/:id', param: 'id', table: 'files' },
	{ pattern: '/api/objects/:id', param: 'id', table: 'objects' },
	// The id is an attempt (work_items) or an object, see routes/work.ts.
	{ pattern: '/api/work/:id', param: 'id', table: 'work_items', alsoTable: 'objects' },
	{ pattern: '/api/held-sends/:id', param: 'id', table: 'held_sends' },
	{ pattern: '/api/triggers/:id', param: 'id', table: 'triggers' },
	{ pattern: '/api/trash/:id', param: 'id', table: 'trash' },
	{ pattern: '/api/notifications/:id', param: 'id', table: 'notifications' },
	{ pattern: '/api/installed-loops/:id', param: 'id', table: 'installed_loops' },
	{ pattern: '/api/mandates/rows/:id', param: 'id', table: 'mandates' },
	{ pattern: '/api/invites/:id', param: 'id', table: 'workspace_invitations' },
	{ pattern: '/api/workspaces/:workspaceId/skills', param: 'workspaceId', table: 'workspaces' },
]

export type OwnerRoute = {
	/** Path prefix, matched on whole path segments. */
	prefix: string
	reason: string
}

/**
 * Routes that stay on the system connection when they carry no workspace header. A request that
 * does carry one is scoped from it, whatever group its route is in.
 */
export const OWNER_ROUTES: OwnerRoute[] = [
	{ prefix: '/api/health', reason: 'Probes, no workspace.' },
	{ prefix: '/api/openapi.json', reason: 'The public API description.' },
	{ prefix: '/.well-known', reason: 'Public discovery documents.' },
	{ prefix: '/oauth', reason: 'OAuth token and client metadata, before any workspace is known.' },
	{ prefix: '/method', reason: 'Public pages.' },
	{ prefix: '/mcp', reason: 'MCP over HTTP; the tools call the API, which scopes.' },
	{
		prefix: '/api/webhooks',
		reason:
			'Called by other systems; each one finds its workspace from a signed token or the payload.',
	},
	{ prefix: '/api/internal', reason: 'Called by the agent hosts, for sessions of any workspace.' },
	{ prefix: '/api/public', reason: 'Public, no member.' },
	{ prefix: '/api/admin', reason: 'Operator routes across every workspace.' },
	{ prefix: '/api/auth', reason: 'Sign-in and password reset: no member yet.' },
	{ prefix: '/api/device-auth', reason: 'Device sign-in: no member yet.' },
	{ prefix: '/api/account', reason: 'The signed-in person across all their workspaces.' },
	{ prefix: '/api/link-previews', reason: 'Public image tokens.' },
	{
		prefix: '/api/actors',
		reason:
			'An actor belongs to many workspaces; its workspace comes from the body or its membership.',
	},
	{
		prefix: '/api/workspaces',
		reason:
			'Creates, lists, transfers and deletes workspaces and members: across workspaces by nature.',
	},
	{
		prefix: '/api/invites',
		reason: 'Invitations are accepted by token or created for a workspace named in the body.',
	},
	{
		prefix: '/api/relationships',
		reason:
			'An edge has no workspace column (it points at objects, sessions and actors); the route checks both ends.',
	},
	{
		prefix: '/api/marketplace',
		reason: 'The catalogue is global; install and uninstall name the workspace in the body.',
	},
	{
		prefix: '/api/installed-loops',
		reason: 'List and install name the workspace in the query or body.',
	},
	{
		prefix: '/api/mandates',
		reason: 'Overview, replay and new rows name the workspace in the query or body.',
	},
	{
		prefix: '/api/access',
		reason:
			'Stop, Resume and the protection switches of one workspace. Each route refuses a request without the X-Workspace-Id header, so the header scopes it.',
	},
	{
		prefix: '/api/integrations',
		reason:
			'OAuth callbacks (signed state), provider lists and gateways; tool calls reach the API with a header.',
	},
	{
		prefix: '/api/custom-mcp-servers',
		reason: 'Gateway for a connected server; the tools call the API, which scopes.',
	},
	{ prefix: '/api/pilot-gate', reason: 'Gate checks called by the agent hosts.' },
	{ prefix: '/api/rehearsal', reason: 'Operator rehearsal routes.' },
	{
		prefix: '/api/gate-records',
		reason: 'Reads of the gate records; the workspace comes from the header when one is sent.',
	},
	{
		prefix: '/api/receipt-intake',
		reason: 'Signed upload and email intake; the workspace comes from the signed token.',
	},
	{ prefix: '/api/billing', reason: 'Billing of the signed-in person across workspaces.' },
	{ prefix: '/api/devices', reason: 'Phones and browsers of one actor.' },
	{ prefix: '/api/notification-preferences', reason: 'Settings of one actor, not of a workspace.' },
	{ prefix: '/api/live-activities', reason: 'Per device of one actor.' },
	{ prefix: '/api/web-push', reason: 'Per browser of one actor.' },
	{ prefix: '/api/email', reason: 'One-click links from emails, signed.' },
	{ prefix: '/api/oauth', reason: 'The consent screen for connections, across workspaces.' },
	{ prefix: '/api/feature-flags', reason: 'Flags of the signed-in person.' },
	{
		prefix: '/api/voice-sessions',
		reason: 'Waits on a live voice call; set per call, not per request.',
	},
	{ prefix: '/api/transcriptions', reason: 'Waits on an outside service.' },
	{ prefix: '/api/events', reason: 'A stream: the response outlives the handler.' },
	{ prefix: '/api/sessions', reason: 'Log stream: the response outlives the handler.' },
	{ prefix: '/api/github-proxy', reason: 'Forwards to GitHub; waits on an outside call.' },
	{ prefix: '/api/claude-oauth', reason: 'Connection set-up of the signed-in person.' },
	{ prefix: '/api/test-grants', reason: 'Only mounted for the end-to-end test stack.' },
	{
		prefix: '/api/work/report',
		reason:
			'report_work: finds the attempt from the session of the caller. The tool sends the workspace header, which scopes it; without one it only touches that same session.',
	},
]

/**
 * The web app fallback (GET /*): serves built files and index.html, and never touches the
 * database. Only mounted when the built web files exist, so it is listed by path, not by prefix.
 */
export const STATIC_FALLBACK_ROUTE = { method: 'GET', path: '/*' } as const

/**
 * Routes that wait on something between their queries (an outside service, a desktop that is
 * restarting). They are scoped like any other, but per database call instead of for the whole
 * request, so a slow wait never holds a pooled connection idle in a transaction. Streams are
 * handled the same way (see isStreamPath in workspace-scope.ts).
 */
export const PER_CALL_ROUTES: OwnerRoute[] = [
	{
		prefix: '/api/integrations',
		reason: 'Calls the provider (for example Resend) between queries.',
	},
	{
		prefix: '/api/desktop',
		reason: 'Polls the desktop helper while it restarts.',
	},
	{
		prefix: '/api/events/export',
		reason:
			'Streams the history file: the body is read after the handler returns, when a request transaction has already committed.',
	},
]

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The rule a path matches and the id it names, or null. A path with an id that is not a UUID matches nothing. */
export function matchResourceRoute(
	path: string,
	rules: ResourceRule[] = RESOURCE_ROUTES,
): { rule: ResourceRule; id: string } | null {
	const segments = path.split('/')
	for (const rule of rules) {
		const pattern = rule.pattern.split('/')
		if (segments.length < pattern.length) continue
		let id: string | null = null
		let ok = true
		for (let i = 0; i < pattern.length; i++) {
			const want = pattern[i] ?? ''
			const got = segments[i] ?? ''
			if (want.startsWith(':')) {
				if (want.slice(1) === rule.param) id = got
			} else if (want !== got) {
				ok = false
				break
			}
		}
		if (ok && id !== null && UUID_RE.test(id)) return { rule, id }
	}
	return null
}

/** True when `path` equals `prefix` or continues it at a segment boundary. */
export function pathStartsWith(path: string, prefix: string) {
	return path === prefix || path.startsWith(`${prefix}/`)
}

export function findOwnerRoute(path: string): OwnerRoute | undefined {
	return OWNER_ROUTES.find((r) => pathStartsWith(path, r.prefix))
}
