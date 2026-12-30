import { readFileSync } from 'node:fs'
import { classifyOAuthRoute } from '@maskin/auth'
import type { Database } from '@maskin/db'
import type { PgNotifyBridge } from '@maskin/realtime'
import type { StorageProvider } from '@maskin/storage'
import { describe, expect, it } from 'vitest'
import { type AppDeps, createApp } from '../app-factory'
import type { AgentStorageManager } from '../services/agent-storage'
import type { SessionManager } from '../services/session-manager'

/**
 * Drift guard for the mat_ route allowlist (packages/auth/src/oauth-route-allowlist.ts).
 *
 * The allowlist is "the routes the MCP tools call". This reads every REST call packages/mcp
 * makes and checks it against the real route table, so a tool that starts calling a refused
 * route (and would fail under a Claude connector token) shows up here as a failure that
 * someone has to acknowledge, instead of as a support ticket.
 *
 * It reads call sites out of the source text, so it covers calls written as
 * ('METHOD', '/api/path') in packages/mcp/src/server.ts. Extension tools under /api/m/ build
 * their path at runtime and are refused for mat_ tokens in v1.
 */

// Tools that call these routes answer a 403 under a Claude connector token in v1, on purpose.
const UNAVAILABLE_UNDER_OAUTH = [
	'DELETE /api/actors/x', // delete_agent: irreversible, and a person's own AI tool must not stand in for the approval card
	'DELETE /api/conversations/x/participants/x', // newer MCP tool, route not yet checked for the token's workspace pin
	'DELETE /api/integrations/x', // disconnect_integration: third-party credentials
	'DELETE /api/objects/x/go-ahead', // take_back_go_ahead: newer MCP tool, route not yet checked for the token's workspace pin
	'GET /api/actors/x/access', // newer MCP tool, route not yet checked for the token's workspace pin
	'GET /api/conversations', // newer MCP tool, route not yet checked for the token's workspace pin
	'GET /api/conversations/x/files', // list_files with conversation_id: newer MCP tool, route not yet checked for the token's workspace pin
	'GET /api/data/query', // newer MCP tool, route not yet checked for the token's workspace pin
	'GET /api/firm-lookups/firms/x', // get_firm: spends a lookup, for agents already in a workspace only, never a person's own AI tool
	'GET /api/for-you',
	'GET /api/held-sends/digest', // get_daily_digest: newer MCP tool, route not yet checked for the token's workspace pin // newer MCP tool, route not yet checked for the token's workspace pin
	'GET /api/installed-loops', // list_marketplace: newer MCP tool, route not yet checked for the token's workspace pin
	'GET /api/integrations/gmail/search', // gmail_search_mail: newer MCP tool, route not yet checked for the token's workspace pin
	'GET /api/integrations/gmail/thread', // gmail_read_thread: newer MCP tool, route not yet checked for the token's workspace pin
	'GET /api/integrations/google-calendar/calendars', // google_calendar_list_calendars: newer MCP tool, route not yet checked for the token's workspace pin
	'GET /api/integrations/google-calendar/events', // google_calendar_list_events: newer MCP tool, route not yet checked for the token's workspace pin
	'GET /api/sessions/x/activity', // newer MCP tool, route not yet checked for the token's workspace pin
	'GET /api/sessions/x/keychain-credentials', // newer MCP tool, route not yet checked for the token's workspace pin
	'GET /api/work', // list_work: newer MCP tool, route not yet checked for the token's workspace pin
	'GET /api/work/x', // get_work: newer MCP tool, route not yet checked for the token's workspace pin
	'PATCH /api/objects/x/next-step', // update_next_step: newer MCP tool, route not yet checked for the token's workspace pin
	'PATCH /api/workspaces/x', // update_workspace: workspace settings
	'POST /api/actors', // create_actor: returns a new API key
	'POST /api/conversations', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/conversations/x/archive', // archive_chat: newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/conversations/x/participants', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/files/tags/merge', // merge_file_tags: newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/files/tags/rename', // rename_file_tag: newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/files/x/proposals', // propose_file_changes: newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/firm-lookups/find', // find_firms: spends a lookup, for agents already in a workspace only, never a person's own AI tool
	'POST /api/for-you/withdrawals', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/installed-loops/x/fork', // fork_loop: newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/integrations/gmail/archive-threads', // gmail_archive_threads: newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/integrations/gmail/end-state', // register_end_state: newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/integrations/gmail/save-attachment', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/integrations/gmail/send', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/integrations/gmail/thread-labels', // gmail_change_labels: newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/integrations/resend/send', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/integrations/x/connect', // connect_integration: third-party credentials
	'POST /api/invites', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/objects/bulk-update', // bulk_update_objects: writes up to 200 records at once, route not yet checked for the token's workspace pin
	'POST /api/objects/x/approval', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/objects/x/chat-approval', // approve_draft_from_chat: an approval gate, never through a person's own AI tool
	'POST /api/objects/x/chat-rejection', // reject_draft_from_chat: same family as approve_draft_from_chat, a person's no logged by an agent
	'POST /api/objects/x/check-result', // submit_check_result: only the workspace checker agent, never a person's own AI tool
	'POST /api/objects/x/done-when/skip', // skip_done_when: newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/objects/x/go-ahead', // record_go_ahead: a go-ahead is a person's own say-so, never through their AI tool
	'POST /api/objects/x/next-step', // set_next_step: newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/objects/x/schedule-next-step', // schedule_next_step: same route family as set_next_step
	'POST /api/pilot-gate/check', // every Maskin tool on the outbound list asks it first: a held call and its approval belong to an agent session, never to a person's own AI tool
	'POST /api/sessions/x/ask', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/sessions/x/computer-card', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/sessions/x/connect-card', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/sessions/x/continue', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/sessions/x/input', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/sessions/x/integration-access-card', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/sessions/x/integration-owner-card', // request_integration_owner: a person picks the owner, never through their own AI tool
	'POST /api/sessions/x/keychain-access-card', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/sessions/x/keychain-card', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/sessions/x/mcp-server-card', // newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/transcriptions/files/x', // transcribe_file: spends plan usage, route not yet checked for the token's workspace pin
	'POST /api/work/report', // report_work: newer MCP tool, route not yet checked for the token's workspace pin
	'POST /api/workspaces', // create_workspace
	'POST /api/workspaces/x/members', // add_member: changes who is in a workspace
	'PUT /api/integrations/x/default-access', // newer MCP tool, route not yet checked for the token's workspace pin
]

// The MCP server calls a route the API does not register. Empty since GET /api/triggers/:id exists.
const CALLS_TO_UNREGISTERED_ROUTES: string[] = []

function registeredApiRoutes(): string[] {
	const deps: AppDeps = {
		db: {} as unknown as Database,
		notifyBridge: {} as unknown as PgNotifyBridge,
		sessionManager: {} as unknown as SessionManager,
		agentStorage: {} as unknown as AgentStorageManager,
		storageProvider: {} as unknown as StorageProvider,
	}
	const app = createApp(deps, { includeExtensions: false })
	return [
		...new Set(
			app.routes
				.filter((r) => r.path.startsWith('/api/') && !r.path.includes('*'))
				.map((r) => `${r.method} ${r.path}`),
		),
	]
}

/** '/api/files/${id}?x=1' becomes '/api/files/x'; a '${...}' suffix on a segment is a query string. */
function normalisePath(template: string): string {
	const out: string[] = []
	for (const segment of template.split('?')[0].split('/')) {
		if (segment.includes('${') && !segment.startsWith('${')) {
			out.push(segment.slice(0, segment.indexOf('${')))
			break
		}
		out.push(segment.startsWith('${') ? 'x' : segment)
	}
	return out.join('/')
}

function patternMatches(pattern: string, concrete: string): boolean {
	const a = pattern.split('/')
	const b = concrete.split('/')
	return (
		a.length === b.length && a.every((seg, i) => (seg.startsWith(':') ? b[i] !== '' : seg === b[i]))
	)
}

function mcpCalls(): string[] {
	const source = readFileSync(
		new URL('../../../../packages/mcp/src/server.ts', import.meta.url),
		'utf8',
	)
	const calls = new Set<string>()
	for (const m of source.matchAll(/'(GET|POST|PATCH|PUT|DELETE)',\s*[`'](\/api\/[^`']*)[`']/g)) {
		calls.add(`${m[1]} ${normalisePath(m[2])}`)
	}
	return [...calls].sort()
}

describe('MCP tool calls vs the mat_ route allowlist', () => {
	const routes = registeredApiRoutes()
	const calls = mcpCalls()

	function routesFor(call: string): string[] {
		const [method, path] = call.split(' ')
		return routes.filter((r) => {
			const [routeMethod, routePath] = r.split(' ')
			return routeMethod === method && patternMatches(routePath, path)
		})
	}

	it('finds the MCP call sites it is meant to guard', () => {
		expect(calls.length).toBeGreaterThan(50)
		expect(calls).toContain('GET /api/objects/x')
		expect(calls).toContain('POST /api/graph')
	})

	it('allows every route an MCP tool calls, except the ones that are unavailable on purpose', () => {
		const notAllowed = calls.filter((call) => {
			const hits = routesFor(call)
			if (hits.length === 0) return false
			return !hits.some((r) => {
				const [method, path] = r.split(' ')
				return classifyOAuthRoute(method, path) === 'allowed'
			})
		})
		expect(notAllowed).toEqual(UNAVAILABLE_UNDER_OAUTH)
	})

	it('knows which MCP calls have no registered route', () => {
		expect(calls.filter((call) => routesFor(call).length === 0)).toEqual(
			CALLS_TO_UNREGISTERED_ROUTES,
		)
	})
})
