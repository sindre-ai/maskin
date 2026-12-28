import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccess, AgentLevels } from '../../../lib/integrations/agent-access'
import {
	gateGithubRequest,
	githubActionFor,
	githubToolName,
	parseGithubProxyPath,
} from '../../../lib/integrations/github-proxy'

const mocks = vi.hoisted(() => ({
	loadAgentLevels: vi.fn(),
	loadMandateRows: vi.fn(),
	holdOutsideFlow: vi.fn(),
	checkPilotHold: vi.fn(),
}))

vi.mock('../../../lib/mandates/resolver', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../lib/mandates/resolver')>()),
	...(await import('../mandates/resolver-mocks')).noProtections,
}))
vi.mock('../../../lib/mandates/record', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../lib/mandates/record')>()),
	...(await import('../mandates/resolver-mocks')).noRecords,
}))
vi.mock('../../../lib/integrations/agent-access', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../lib/integrations/agent-access')>()
	return { ...actual, loadAgentLevels: mocks.loadAgentLevels }
})
vi.mock('@mandat/api/store', () => ({ loadCapabilityGrants: vi.fn(async () => []) }))
// These cases use a workspace that has not moved to grants, so the gate reads the old rules.
vi.mock('../../../lib/mandates/moved-marker', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../lib/mandates/moved-marker')>()),
	readsGrants: async () => false,
}))
vi.mock('../../../lib/mandates/rows', () => ({ loadMandateRows: mocks.loadMandateRows }))
vi.mock('../../../lib/pilot-hold', () => ({
	holdOutsideFlow: mocks.holdOutsideFlow,
	checkPilotHold: mocks.checkPilotHold,
}))

describe('parseGithubProxyPath', () => {
	it('maps a git smart-HTTP path and keeps the owner and repo', () => {
		const parsed = parseGithubProxyPath('/git/sindre-ai/maskin.git/info/refs')
		expect(parsed).toEqual({
			target: 'git',
			upstreamPath: '/sindre-ai/maskin.git/info/refs',
			owner: 'sindre-ai',
			repo: 'maskin',
		})
	})

	it('maps the GitHub MCP server paths, which arrive in the Enterprise shape', () => {
		expect(parseGithubProxyPath('/api/v3/repos/sindre-ai/maskin/pulls')).toEqual({
			target: 'api',
			upstreamPath: '/repos/sindre-ai/maskin/pulls',
			owner: 'sindre-ai',
			repo: 'maskin',
		})
		expect(parseGithubProxyPath('/api/v3/user')).toEqual({
			target: 'api',
			upstreamPath: '/user',
			owner: null,
			repo: null,
		})
		expect(parseGithubProxyPath('/api/graphql')).toEqual({
			target: 'graphql',
			upstreamPath: '/graphql',
			owner: null,
			repo: null,
		})
		expect(parseGithubProxyPath('/api/uploads/repos/o/r/releases/1/assets')).toEqual({
			target: 'uploads',
			upstreamPath: '/repos/o/r/releases/1/assets',
			owner: null,
			repo: null,
		})
		expect(parseGithubProxyPath('/raw/o/r/main/file.txt')).toEqual({
			target: 'raw',
			upstreamPath: '/o/r/main/file.txt',
			owner: 'o',
			repo: null,
		})
	})

	it('accepts no path it cannot keep on a GitHub host', () => {
		for (const path of [
			'/',
			'/repos/o/r',
			'/git/owner',
			'/git/owner/../etc',
			'/git/owner/repo/../../etc',
			'/git/bad_owner/repo',
			'/api/v3/../../etc',
			'/raw/../etc',
		]) {
			expect(parseGithubProxyPath(path), path).toBeNull()
		}
	})
})

function action(method: string, path: string, search = '', graphqlBody: string | null = null) {
	const parsed = parseGithubProxyPath(path)
	if (!parsed) throw new Error(`path did not parse: ${path}`)
	return githubActionFor({ method, path: parsed, search, graphqlBody })
}

describe('githubActionFor', () => {
	it('reads a clone and a fetch', () => {
		expect(action('GET', '/git/o/r.git/info/refs', '?service=git-upload-pack').write).toBe(false)
		expect(action('POST', '/git/o/r.git/git-upload-pack').write).toBe(false)
	})

	it('treats a push as a write on the branches and pushes tool', () => {
		expect(action('POST', '/git/o/r.git/git-receive-pack')).toEqual({
			write: true,
			tool: 'push_files',
		})
		expect(action('GET', '/git/o/r.git/info/refs', '?service=git-receive-pack')).toEqual({
			write: true,
			tool: 'push_files',
		})
	})

	it('writes a push sent with an encoded service name', () => {
		expect(action('POST', '/git/o/r.git/%67it-receive-pack')).toEqual({
			write: true,
			tool: 'push_files',
		})
		expect(action('POST', '/git/o/r.git/git-%72eceive-pack')).toEqual({
			write: true,
			tool: 'push_files',
		})
		expect(action('GET', '/git/o/r.git/info/refs', '?service=%67it-receive-pack')).toEqual({
			write: true,
			tool: 'push_files',
		})
	})

	it('writes every git POST that does not name a fetch, decoded, and every malformed one', () => {
		expect(action('POST', '/git/o/r.git/git-upload-pack')).toEqual({ write: false, tool: null })
		expect(action('POST', '/git/o/r.git/%67it-upload-pack')).toEqual({ write: false, tool: null })
		expect(action('POST', '/git/o/r.git/anything-else')).toEqual({
			write: true,
			tool: 'push_files',
		})
		expect(action('POST', '/git/o/r.git/git-upload-pack%')).toEqual({
			write: true,
			tool: 'push_files',
		})
	})

	it('writes any non-read uploads call, which needs Full at the integration level', () => {
		expect(action('POST', '/api/uploads/repos/o/r/releases/1/assets')).toEqual({
			write: true,
			tool: null,
		})
		expect(action('DELETE', '/api/uploads/repos/o/r/releases/1/assets/2')).toEqual({
			write: true,
			tool: null,
		})
		expect(action('GET', '/api/uploads/repos/o/r/releases/1/assets').write).toBe(false)
		expect(action('HEAD', '/api/uploads/repos/o/r/releases/1/assets').write).toBe(false)
	})

	it('reads every GET of the REST API', () => {
		expect(action('GET', '/api/v3/repos/o/r/pulls').write).toBe(false)
		expect(action('HEAD', '/api/v3/repos/o/r').write).toBe(false)
	})

	it('maps REST writes to the tool whose group owns them', () => {
		expect(action('POST', '/api/v3/repos/o/r/issues')).toEqual({
			write: true,
			tool: 'issue_write',
		})
		expect(action('POST', '/api/v3/repos/o/r/issues/12/comments')).toEqual({
			write: true,
			tool: 'add_issue_comment',
		})
		expect(action('POST', '/api/v3/repos/o/r/pulls')).toEqual({
			write: true,
			tool: 'create_pull_request',
		})
		expect(action('PUT', '/api/v3/repos/o/r/pulls/3/merge')).toEqual({
			write: true,
			tool: 'merge_pull_request',
		})
		expect(action('PUT', '/api/v3/repos/o/r/contents/path/file.ts')).toEqual({
			write: true,
			tool: 'create_or_update_file',
		})
		expect(action('DELETE', '/api/v3/repos/o/r')).toEqual({
			write: true,
			tool: 'delete_repository',
		})
		expect(action('POST', '/api/v3/repos/o/r/actions/workflows/ci.yml/dispatches')).toEqual({
			write: true,
			tool: 'actions_run_trigger',
		})
	})

	it('counts an unmapped write as a write with no tool, so it follows the integration level', () => {
		expect(action('POST', '/api/v3/repos/o/r/labels')).toEqual({ write: true, tool: null })
		expect(githubToolName({ write: true, tool: null })).toBe('github_write')
	})

	it('reads a GraphQL query and writes a mutation', () => {
		expect(action('POST', '/api/graphql', '', '{"query":"query { viewer { login } }"}').write).toBe(
			false,
		)
		expect(
			action(
				'POST',
				'/api/graphql',
				'',
				'{"query":"mutation { addStar(input:{}) { clientMutationId } }"}',
			).write,
		).toBe(true)
	})

	it('reads the GraphQL document decoded, and holds anything it cannot decode as a write', () => {
		expect(
			action(
				'POST',
				'/api/graphql',
				'',
				'{"query":"\\u006dutation { addStar(input:{}) { clientMutationId } }"}',
			).write,
		).toBe(true)
		expect(action('POST', '/api/graphql', '', 'not json').write).toBe(true)
		expect(action('POST', '/api/graphql', '', '{"documentId":"abc"}').write).toBe(true)
		expect(action('POST', '/api/graphql', '', '').write).toBe(true)
	})
})

function levelsAt(level: AgentAccess): AgentLevels {
	return { provider: 'github', forTool: () => level }
}

async function gate(
	method: string,
	path: string,
	extra: { search?: string; sessionId?: string } = {},
) {
	const parsed = parseGithubProxyPath(path)
	if (!parsed) throw new Error(`path did not parse: ${path}`)
	return gateGithubRequest({
		db: {} as never,
		workspaceId: 'ws-1',
		actorId: 'agent-1',
		integrationId: 'integration-1',
		sessionId: extra.sessionId ?? null,
		method,
		path: parsed,
		search: extra.search ?? '',
	})
}

describe('gateGithubRequest', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.loadMandateRows.mockResolvedValue([])
		mocks.checkPilotHold.mockResolvedValue({ held: false })
		mocks.holdOutsideFlow.mockResolvedValue({ held: false })
	})

	it('lets a read through at Read access without weighing any row', async () => {
		mocks.loadAgentLevels.mockResolvedValue(levelsAt('read'))
		expect(await gate('GET', '/api/v3/repos/sindre-ai/maskin')).toEqual({ ok: true })
		expect(
			await gate('GET', '/git/sindre-ai/maskin.git/info/refs', {
				search: '?service=git-upload-pack',
			}),
		).toEqual({ ok: true })
		expect(mocks.loadMandateRows).not.toHaveBeenCalled()
	})

	it('refuses every read at No access, REST and clone alike', async () => {
		mocks.loadAgentLevels.mockResolvedValue(levelsAt('none'))
		const rest = await gate('GET', '/api/v3/repos/sindre-ai/maskin')
		const clone = await gate('GET', '/git/sindre-ai/maskin.git/info/refs', {
			search: '?service=git-upload-pack',
		})
		for (const result of [rest, clone]) {
			expect(result.ok).toBe(false)
			if (result.ok) throw new Error('expected a refusal')
			expect(result.message).toContain('Access denied')
			expect(result.message).toContain('no access to GitHub')
		}
	})

	it('refuses a push at Read access', async () => {
		mocks.loadAgentLevels.mockResolvedValue(levelsAt('read'))
		const result = await gate('POST', '/git/sindre-ai/maskin.git/git-receive-pack')
		expect(result.ok).toBe(false)
		if (result.ok) throw new Error('expected a refusal')
		expect(result.message).toContain('Access denied')
		expect(result.message).toContain('Full access')
	})

	it('refuses an encoded push and a release-asset upload at Read access', async () => {
		mocks.loadAgentLevels.mockResolvedValue(levelsAt('read'))
		const push = await gate('POST', '/git/sindre-ai/maskin.git/%67it-receive-pack')
		const upload = await gate('POST', '/api/uploads/repos/sindre-ai/maskin/releases/1/assets')
		for (const result of [push, upload]) {
			expect(result.ok).toBe(false)
			if (result.ok) throw new Error('expected a refusal')
			expect(result.message).toContain('Access denied')
			expect(result.message).toContain('Full access')
		}
		expect(mocks.loadMandateRows).not.toHaveBeenCalled()
	})

	it('holds a write when an Ask row covers it, and posts the card to the session item', async () => {
		mocks.loadAgentLevels.mockResolvedValue(levelsAt('read_write'))
		mocks.loadMandateRows.mockResolvedValue([
			{
				id: 'row-1',
				agentId: null,
				kind: 'tool:github',
				audience: null,
				initiator: null,
				tier: 'ask',
				source: 'person',
			},
		])
		mocks.holdOutsideFlow.mockResolvedValue({
			held: true,
			message: 'This GitHub write waits for a person. Nothing was done.',
		})

		const result = await gate('POST', '/api/v3/repos/sindre-ai/maskin/issues', {
			sessionId: 'session-1',
		})

		expect(result.ok).toBe(false)
		if (result.ok) throw new Error('expected a hold')
		expect(result.message).toContain('waits for a person')
		expect(mocks.holdOutsideFlow).toHaveBeenCalledOnce()
	})
})
