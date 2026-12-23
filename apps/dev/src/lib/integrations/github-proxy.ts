import { loadCapabilityGrants } from '@mandat/api'
import type { Database } from '@maskin/db'
import { logger } from '../logger'
import { loadMandateRows } from '../mandates/rows'
import { decideToolCallByRules } from '../mandates/tool-call'
import { wordDecision } from '../mandates/wording'
import { checkPilotHold, holdOutsideFlow } from '../pilot-hold'
import { type AgentLevels, flatLevels, loadAgentLevels } from './agent-access'
import { accessDeniedMessage, allows } from './tool-gate'
import { groupOfTool } from './tool-groups'
import { classifyLevel } from './tool-kinds'

/**
 * The GitHub proxy: the one path from an agent's container to GitHub.
 *
 * The installation token lives in this process and never enters the container. Git reaches
 * GitHub through the `/git/<owner>/<repo>` prefix (the container rewrites
 * `https://github.com/<owner>/` to its own loopback forwarder), and the GitHub MCP server is
 * pointed at `/api/v3`, `/api/graphql`, `/api/uploads` and `/raw` (a GitHub Enterprise host
 * shape, which is what the binary builds from a loopback GITHUB_HOST).
 *
 * Every write is decided here with the same level, row and hold machinery every other tool
 * call uses (mandates spec, task 11). Reads need the integration at read or above.
 */

export type GithubProxyTarget = 'git' | 'api' | 'graphql' | 'uploads' | 'raw'

export interface GithubProxyPath {
	target: GithubProxyTarget
	/** Path on the upstream host, starting with "/". For git it keeps the owner and repo. */
	upstreamPath: string
	/** The owner login the path names, lowercased. Null when the path names none. */
	owner: string | null
	/** The repo name the path names, when it names one. Used only for labels and records. */
	repo: string | null
}

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/

/** The proxy never builds an upstream URL from anything but a checked path. */
function safePath(path: string): string | null {
	if (!path.startsWith('/')) return null
	if (path.includes('..') || path.includes('\\') || path.includes('\0')) return null
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
	if (/[\u0000-\u001f\u007f]/.test(path)) return null
	return path
}

/**
 * Splits the path after `/api/github-proxy` into the upstream it belongs to. Returns null for
 * anything the proxy does not front, which the route answers with 404.
 */
export function parseGithubProxyPath(pathname: string): GithubProxyPath | null {
	const path = safePath(pathname)
	if (!path) return null

	if (path === '/git' || path.startsWith('/git/')) {
		const rest = path.slice('/git/'.length)
		const [owner, repo, ...others] = rest.split('/')
		if (!owner || !OWNER_RE.test(owner)) return null
		if (!repo || !REPO_RE.test(repo)) return null
		const upstream = `/${[owner, repo, ...others].join('/')}`
		return {
			target: 'git',
			upstreamPath: upstream,
			owner: owner.toLowerCase(),
			repo: repo.replace(/\.git$/, ''),
		}
	}

	if (path === '/api/v3' || path.startsWith('/api/v3/')) {
		const upstream = path.slice('/api/v3'.length) || '/'
		const repos = /^\/repos\/([^/]+)\/([^/]+)(?:\/|$)/.exec(upstream)
		const orgs = /^\/orgs\/([^/]+)(?:\/|$)/.exec(upstream)
		const owner = repos?.[1] ?? orgs?.[1] ?? null
		return {
			target: 'api',
			upstreamPath: upstream,
			owner: owner && OWNER_RE.test(owner) ? owner.toLowerCase() : null,
			repo: repos?.[2] && REPO_RE.test(repos[2]) ? repos[2] : null,
		}
	}

	if (path === '/api/graphql') {
		return { target: 'graphql', upstreamPath: '/graphql', owner: null, repo: null }
	}

	if (path === '/api/uploads' || path.startsWith('/api/uploads/')) {
		return {
			target: 'uploads',
			upstreamPath: path.slice('/api/uploads'.length) || '/',
			owner: null,
			repo: null,
		}
	}

	if (path === '/raw' || path.startsWith('/raw/')) {
		const upstream = path.slice('/raw'.length) || '/'
		const parts = upstream.split('/').filter(Boolean)
		const owner = parts[0] ?? null
		return {
			target: 'raw',
			upstreamPath: upstream,
			owner: owner && OWNER_RE.test(owner) ? owner.toLowerCase() : null,
			repo: null,
		}
	}

	return null
}

export interface GithubRequestAction {
	/** false for a read: the gate lets it through and nothing is recorded. */
	write: boolean
	/**
	 * The GitHub MCP tool this request corresponds to, when one maps cleanly. Null means the
	 * request writes but no tool in the group map owns that endpoint; it then follows the
	 * integration level, the same rule as a write tool in no group.
	 */
	tool: string | null
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * GitHub REST endpoints that write, by method and path, mapped to the MCP tool that owns the
 * same action. Kept beside ACTION_GROUPS['github'] so a group level a person set on "Issues and
 * comments" decides the REST calls that create an issue or a comment.
 */
const REST_WRITES: ReadonlyArray<{ method: string; path: RegExp; tool: string }> = [
	{ method: 'POST', path: /^\/repos\/[^/]+\/[^/]+\/issues$/, tool: 'issue_write' },
	{ method: 'PATCH', path: /^\/repos\/[^/]+\/[^/]+\/issues\/\d+$/, tool: 'issue_write' },
	{
		method: 'POST',
		path: /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/,
		tool: 'add_issue_comment',
	},
	{
		method: 'PATCH',
		path: /^\/repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/,
		tool: 'update_issue_comment',
	},
	{ method: 'POST', path: /^\/repos\/[^/]+\/[^/]+\/pulls$/, tool: 'create_pull_request' },
	{
		method: 'PATCH',
		path: /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/,
		tool: 'update_pull_request',
	},
	{
		method: 'PUT',
		path: /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/merge$/,
		tool: 'merge_pull_request',
	},
	{
		method: 'POST',
		path: /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/reviews$/,
		tool: 'pull_request_review_write',
	},
	{
		method: 'POST',
		path: /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/comments$/,
		tool: 'pull_request_review_write',
	},
	{
		method: 'POST',
		path: /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/requested_reviewers$/,
		tool: 'update_pull_request',
	},
	{
		method: 'POST',
		path: /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/update-branch$/,
		tool: 'update_pull_request_branch',
	},
	{ method: 'POST', path: /^\/repos\/[^/]+\/[^/]+\/git\/refs$/, tool: 'create_branch' },
	{ method: 'PATCH', path: /^\/repos\/[^/]+\/[^/]+\/git\/refs\/.+$/, tool: 'create_branch' },
	{
		method: 'PUT',
		path: /^\/repos\/[^/]+\/[^/]+\/contents\/.*$/,
		tool: 'create_or_update_file',
	},
	{
		method: 'DELETE',
		path: /^\/repos\/[^/]+\/[^/]+\/contents\/.*$/,
		tool: 'delete_file',
	},
	{ method: 'POST', path: /^\/repos\/[^/]+\/[^/]+\/forks$/, tool: 'fork_repository' },
	{ method: 'POST', path: /^\/user\/repos$/, tool: 'create_repository' },
	{ method: 'POST', path: /^\/orgs\/[^/]+\/repos$/, tool: 'create_repository' },
	{ method: 'DELETE', path: /^\/repos\/[^/]+\/[^/]+$/, tool: 'delete_repository' },
	{
		method: 'POST',
		path: /^\/repos\/[^/]+\/[^/]+\/actions\/workflows\/[^/]+\/dispatches$/,
		tool: 'actions_run_trigger',
	},
]

/**
 * Whether a GraphQL document writes. A query is a read; a mutation is not. The document is read
 * from the decoded JSON, because escapes can spell a keyword the raw text does not show, and
 * anything that is not a JSON body with a query string is held as a write rather than guessed.
 */
function graphqlWrites(body: string | null | undefined): boolean {
	if (!body) return true
	try {
		const parsed: unknown = JSON.parse(body)
		const query =
			parsed && typeof parsed === 'object' && 'query' in parsed
				? (parsed as { query?: unknown }).query
				: null
		if (typeof query !== 'string') return true
		return /\bmutation\b/i.test(query)
	} catch {
		return true
	}
}

/** Decodes one path segment or query value, or null when the encoding is malformed. */
function decode(value: string): string | null {
	try {
		return decodeURIComponent(value)
	} catch {
		return null
	}
}

/**
 * What one proxied request is, for the gate. Git is judged by the smart-HTTP service: a fetch
 * names upload-pack, and every other POST is a push. The path is percent-encoded on the wire and
 * forwarded unchanged, so the segments are decoded before they are compared: otherwise an encoded
 * receive-pack would wear the name of a read and get the token.
 */
export function githubActionFor(input: {
	method: string
	path: GithubProxyPath
	search?: string
	graphqlBody?: string | null
}): GithubRequestAction {
	const method = input.method.toUpperCase()
	const { target, upstreamPath } = input.path
	const readOnly = method === 'GET' || method === 'HEAD'

	if (target === 'graphql') {
		const write = !readOnly && graphqlWrites(input.graphqlBody)
		return { write, tool: null }
	}

	if (target === 'git') {
		const service = decode(new URLSearchParams(input.search ?? '').get('service') ?? '')
		if (service === 'git-receive-pack') return { write: true, tool: 'push_files' }
		if (readOnly) return { write: false, tool: null }
		// Fail closed: only a POST whose decoded last segment names a fetch is a read. Anything
		// else on a git path, including an encoding we cannot read, is a push.
		const lastSegment = decode(upstreamPath.split('/').pop() ?? '')
		if (method === 'POST' && lastSegment === 'git-upload-pack') return { write: false, tool: null }
		return { write: true, tool: 'push_files' }
	}

	// A release asset is uploaded to the uploads host. No tool in the group map owns it, so the
	// integration level decides and it needs Full.
	if (target === 'uploads') return { write: !readOnly, tool: null }

	if (target !== 'api') return { write: false, tool: null }
	if (READ_METHODS.has(method)) return { write: false, tool: null }

	const match = REST_WRITES.find((rule) => rule.method === method && rule.path.test(upstreamPath))
	return { write: true, tool: match?.tool ?? null }
}

/** The name the gate, the card and a refusal use for a proxied call. */
export function githubToolName(action: GithubRequestAction): string {
	return action.tool ?? 'github_write'
}

export interface GithubGateInput {
	db: Database
	workspaceId: string
	actorId: string
	integrationId: string
	/** The calling session, from X-Maskin-Session-Id. Holds and cards need it. */
	sessionId?: string | null
	method: string
	path: GithubProxyPath
	search?: string
	graphqlBody?: string | null
}

export type GithubGateResult = { ok: true } | { ok: false; message: string }

/**
 * Decides one proxied request against the agent's access, the mandate rows and any pilot hold.
 * A read needs the integration at read or above: an agent at No access cannot clone or read a
 * repository through the proxy either. A write then faces the same level, row and hold machinery
 * as every other tool call. A refused or held request returns the plain wording the agent gets
 * everywhere else, so a container never sees a bare 403 with no cause.
 */
export async function gateGithubRequest(input: GithubGateInput): Promise<GithubGateResult> {
	const action = githubActionFor({
		method: input.method,
		path: input.path,
		search: input.search,
		graphqlBody: input.graphqlBody,
	})

	const levels: AgentLevels =
		(await loadAgentLevels(input.db, input.workspaceId, input.integrationId, input.actorId)) ??
		flatLevels('none', 'github')

	// A read has no group or row of its own, so the integration level decides. No access means
	// no reads either: the token behind this route is not a second way around the grant.
	if (!action.write) {
		const access = levels.forTool(null)
		if (!allows(access, 'read')) {
			logger.info('GitHub proxy refused a read by level', {
				workspaceId: input.workspaceId,
				agentId: input.actorId,
				integrationId: input.integrationId,
				access,
			})
			return {
				ok: false,
				message: accessDeniedMessage({
					providerLabel: 'GitHub',
					toolName: 'github_read',
					kind: 'read',
					access,
				}),
			}
		}
		return { ok: true }
	}

	const tool = githubToolName(action)
	const access = levels.forTool(action.tool)
	const level = action.tool ? classifyLevel('github', action.tool) : 'full'

	if (!allows(access, level)) {
		const group = action.tool ? groupOfTool('github', action.tool) : undefined
		logger.info('GitHub proxy refused a write by level', {
			workspaceId: input.workspaceId,
			agentId: input.actorId,
			integrationId: input.integrationId,
			tool,
			access,
			level,
		})
		return {
			ok: false,
			message: accessDeniedMessage({
				providerLabel: 'GitHub',
				toolName: tool,
				kind: level,
				access,
				group: group ? { key: group.key, label: group.label } : undefined,
			}),
		}
	}

	if (!input.sessionId) return { ok: true }

	const args = { method: input.method.toUpperCase(), path: input.path.upstreamPath }
	try {
		const rows = await loadMandateRows(input.db, input.workspaceId)
		const grants = await loadCapabilityGrants(input.db, input.workspaceId)
		const decision = decideToolCallByRules({
			provider: 'github',
			toolName: action.tool ?? 'github_write',
			args,
			access,
			agentId: input.actorId,
			rows,
			grants,
			approvalPath: true,
		})
		if (decision.outcome !== 'allow') {
			const wording = wordDecision(decision, 'GitHub tools')
			if (decision.outcome === 'refuse') return { ok: false, message: wording.text }
			const hold = await holdOutsideFlow(input.db, {
				workspaceId: input.workspaceId,
				agentId: input.actorId,
				sessionId: input.sessionId,
				tool: `github__${tool}`,
				args,
			})
			if (hold.held)
				return { ok: false, message: `${hold.message} ${wording.cause} ${wording.changedBy}` }
			return { ok: true }
		}

		const hold = await checkPilotHold(input.db, {
			workspaceId: input.workspaceId,
			agentId: input.actorId,
			sessionId: input.sessionId,
			tool: `github__${tool}`,
			args,
		})
		if (hold.held) return { ok: false, message: hold.message }
	} catch (err) {
		logger.error('Could not read the mandate rules for a GitHub write, holding it', {
			workspaceId: input.workspaceId,
			agentId: input.actorId,
			integrationId: input.integrationId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return {
			ok: false,
			message:
				'This GitHub write was held because the rules for it could not be read just now. Nothing was done. Try again shortly.',
		}
	}

	return { ok: true }
}
