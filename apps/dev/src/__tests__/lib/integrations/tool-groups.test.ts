import type { Database } from '@maskin/db'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

vi.mock('../../../lib/analytics/integration-events', () => ({
	trackIntegrationToolCalled: vi.fn(async () => {}),
}))
const recordEvent = vi.fn(async () => {})
vi.mock('../../../lib/events/record-event', () => ({
	recordEvent: (...a: unknown[]) => recordEvent(...(a as [])),
}))

import {
	type AgentAccess,
	type AgentLevels,
	type LevelInputs,
	attachesServer,
	effectiveLevel,
} from '../../../lib/integrations/agent-access'
import {
	RESEND_SEND_TOOLS,
	annotateToolsList,
	decideToolCall,
} from '../../../lib/integrations/mcp-gateway'
import { registerLinkedInMcpInstance } from '../../../lib/integrations/providers/linkedin-unipile/mcp-server'
import { createSlackMcpServer } from '../../../lib/integrations/providers/slack/mcp-server'
import { gateMcpServer } from '../../../lib/integrations/tool-gate'
import {
	ACTION_GROUPS,
	NO_GROUP_TOOLS,
	checkGroupLevels,
	effectiveGroupLevels,
	groupLevelsAllowed,
	groupOfTool,
	groupsOf,
	providerHasGroups,
} from '../../../lib/integrations/tool-groups'
import { classifyLevel, verbOf } from '../../../lib/integrations/tool-kinds'

const LINKEDIN = 'linkedin-unipile'
const prefixed = (verb: string) => `linkedin-acc-me__${verb}`

/** Level inputs for a connected integration: a saved level, the groups a person set, no Allow, no pilot. */
const inputs = (
	provider: string,
	saved: AgentAccess,
	groups: LevelInputs['groups'] = {},
	over: Partial<LevelInputs> = {},
): LevelInputs => ({
	provider,
	keychain: false,
	saved,
	groups,
	chatAllowed: false,
	inPilot: false,
	...over,
})

/** The agent's levels as the gate and the gateway ask for them, one tool at a time. */
const levelsOf = (i: LevelInputs): AgentLevels => ({
	provider: i.provider,
	forTool: (tool) => effectiveLevel(i, tool),
})

/** The groups whose tools send something, so Draft means something there. */
const SENDS = new Set([
	'linkedin-unipile.posts',
	'linkedin-unipile.comments',
	'linkedin-unipile.messages',
	'linkedin-unipile.connection_requests',
	'gmail.send',
	'slack.messages',
	'resend.own_address_email',
])

/**
 * The tools GitHub's own server lists to an agent (the github-<owner> entry, names unprefixed),
 * read 6 Dec 2026 from the tool list an agent sees. The server runs in the agent's container, so
 * the list is pinned here and a new tool fails the group test until someone places it.
 */
const GITHUB_READ_TOOLS = [
	'actions_get',
	'actions_list',
	'get_commit',
	'get_file_contents',
	'get_job_logs',
	'get_label',
	'get_latest_release',
	'get_me',
	'get_release_by_tag',
	'get_repository_tree',
	'get_tag',
	'get_team_members',
	'get_teams',
	'issue_read',
	'list_branches',
	'list_commits',
	'list_issue_fields',
	'list_issue_types',
	'list_issues',
	'list_pull_requests',
	'list_releases',
	'list_repository_collaborators',
	'list_tags',
	'pull_request_read',
	'search_code',
	'search_commits',
	'search_issues',
	'search_pull_requests',
	'search_repositories',
	'search_users',
]
const GITHUB_WRITE_TOOLS = [
	'actions_run_trigger',
	'add_comment_to_pending_review',
	'add_issue_comment',
	'add_reply_to_pull_request_comment',
	'create_branch',
	'create_or_update_file',
	'create_pull_request',
	'create_repository',
	'delete_file',
	'delete_repository',
	'fork_repository',
	'issue_write',
	'merge_pull_request',
	'pull_request_review_write',
	'push_files',
	'sub_issue_write',
	'update_issue_comment',
	'update_pull_request',
	'update_pull_request_branch',
]

describe('the group map', () => {
	it('has groups on LinkedIn, Gmail, Slack, Resend and GitHub only', () => {
		expect(Object.keys(ACTION_GROUPS).sort()).toEqual(
			[LINKEDIN, 'github', 'gmail', 'resend', 'slack'].sort(),
		)
		expect(providerHasGroups('dinero')).toBe(false)
		expect(groupsOf('dinero')).toEqual([])
	})

	it('names the groups the spec lists', () => {
		const keys = (p: string) => groupsOf(p).map((g) => g.key)
		expect(keys(LINKEDIN)).toEqual([
			'posts',
			'comments',
			'messages',
			'connection_requests',
			'withdraw_delete',
		])
		expect(keys('gmail')).toEqual(['send'])
		expect(keys('slack')).toEqual(['messages', 'reactions', 'deletes'])
		expect(keys('resend')).toEqual(['own_address_email'])
		expect(keys('github')).toEqual([
			'issues_comments',
			'branches_pushes',
			'pull_requests_merges',
			'admin',
		])
	})

	it('puts a tool in one group of its provider only, and every group tool is a write', () => {
		for (const [provider, groups] of Object.entries(ACTION_GROUPS)) {
			const seen = new Set<string>()
			for (const group of groups) {
				expect(group.tools.length, `${provider}.${group.key}`).toBeGreaterThan(0)
				for (const tool of group.tools) {
					expect(seen.has(tool), `${provider}: ${tool} twice`).toBe(false)
					seen.add(tool)
					expect(classifyLevel(provider, tool), `${provider}: ${tool}`).not.toBe('read')
				}
			}
		}
	})

	it('offers Draft exactly on the groups that send, so it never silently means Read', () => {
		for (const [provider, groups] of Object.entries(ACTION_GROUPS)) {
			for (const group of groups) {
				expect(group.draft, group.key).toBe(SENDS.has(`${provider}.${group.key}`))
				expect(groupLevelsAllowed(group).includes('draft')).toBe(group.draft)
			}
		}
		expect(groupsOf(LINKEDIN).find((g) => g.key === 'withdraw_delete')?.draft).toBe(false)
		expect(groupsOf('slack').find((g) => g.key === 'reactions')?.draft).toBe(false)
		expect(groupsOf('slack').find((g) => g.key === 'deletes')?.draft).toBe(false)
	})

	it('keeps withdraw and delete out of posts and connection requests', () => {
		expect(groupOfTool(LINKEDIN, prefixed('delete_post'))?.key).toBe('withdraw_delete')
		expect(groupOfTool(LINKEDIN, prefixed('withdraw_invitation'))?.key).toBe('withdraw_delete')
		expect(groupOfTool(LINKEDIN, prefixed('publish_post'))?.key).toBe('posts')
		expect(groupOfTool(LINKEDIN, prefixed('send_connection_request'))?.key).toBe(
			'connection_requests',
		)
	})

	it('puts the Resend send tools and resend_send_email in the own address group', () => {
		const group = groupsOf('resend')[0]
		for (const tool of [...RESEND_SEND_TOOLS, 'resend_send_email']) {
			expect(group?.tools, tool).toContain(tool)
		}
		// send-event and the rest follow the integration level.
		expect(groupOfTool('resend', 'send-event')).toBeUndefined()
		expect(groupOfTool('resend', 'create-contact')).toBeUndefined()
	})

	it('has one Gmail group, send, for gmail_send_email', () => {
		expect(groupOfTool('gmail', 'gmail_send_email')?.key).toBe('send')
		expect(groupOfTool('gmail', 'create_draft')).toBeUndefined()
		expect(groupOfTool('gmail', 'reply')).toBeUndefined()
		expect(groupOfTool('gmail', 'forward')).toBeUndefined()
	})

	it('places every write tool of the GitHub server in one GitHub group, and no read', () => {
		const grouped = groupsOf('github').flatMap((g) => g.tools)
		expect([...grouped].sort()).toEqual([...GITHUB_WRITE_TOOLS].sort())
		for (const tool of GITHUB_READ_TOOLS) expect(groupOfTool('github', tool), tool).toBeUndefined()
		// Every tool GitHub lists is a read or in a group: a new one fails here until it is placed.
		for (const tool of [...GITHUB_READ_TOOLS, ...GITHUB_WRITE_TOOLS]) {
			expect(GITHUB_READ_TOOLS.includes(tool) || groupOfTool('github', tool), tool).toBeTruthy()
		}
	})

	it('puts GitHub pushes, merges and admin in their own groups', () => {
		expect(groupOfTool('github', 'push_files')?.key).toBe('branches_pushes')
		expect(groupOfTool('github', 'create_or_update_file')?.key).toBe('branches_pushes')
		expect(groupOfTool('github', 'create_pull_request')?.key).toBe('pull_requests_merges')
		expect(groupOfTool('github', 'merge_pull_request')?.key).toBe('pull_requests_merges')
		expect(groupOfTool('github', 'pull_request_review_write')?.key).toBe('pull_requests_merges')
		expect(groupOfTool('github', 'add_issue_comment')?.key).toBe('issues_comments')
		expect(groupOfTool('github', 'delete_repository')?.key).toBe('admin')
		expect(groupOfTool('github', 'actions_run_trigger')?.key).toBe('admin')
	})

	it('offers Read or Full only on every GitHub group, since none has a draft path', () => {
		for (const group of groupsOf('github')) {
			expect(group.draft, group.key).toBe(false)
			expect(groupLevelsAllowed(group)).toEqual(['read', 'read_write'])
		}
	})

	it('puts nothing outside a provider with groups in a group', () => {
		expect(groupOfTool('dinero', 'BookVoucher')).toBeUndefined()
		expect(groupOfTool('linear', 'publish_post')).toBeUndefined()
	})
})

/** The names a server registers, by hooking registerTool before any tool is added. */
function recordRegistered(server: McpServer): string[] {
	const names: string[] = []
	const register = server.registerTool.bind(server) as (name: string, ...rest: unknown[]) => unknown
	server.registerTool = ((name: string, ...rest: unknown[]) => {
		names.push(name)
		return register(name, ...rest)
	}) as unknown as McpServer['registerTool']
	return names
}

describe('every registered write tool is placed', () => {
	function slackTools(): string[] {
		let names: string[] = []
		createSlackMcpServer(
			{
				botToken: 'xoxb-test-token',
				integrationId: 'int-1',
				agentLabel: 'Agent · in ws',
				workspaceId: 'ws-1',
				actorId: 'agent-1',
			},
			(server) => {
				names = recordRegistered(server)
			},
		)
		return names
	}

	function linkedinTools(): string[] {
		const server = new McpServer({ name: 'test', version: '0.0.0' })
		const names = recordRegistered(server)
		registerLinkedInMcpInstance(
			server,
			{
				unipileAccSlug: 'test-acc',
				identityType: 'personal',
				identityUrn: 'urn:li:person:test',
				identitySlug: 'personal',
				displayName: 'Test User',
				mailboxId: null,
				messagingEnabled: true,
				workspaceId: 'ws-1',
				actorId: 'agent-1',
				integrationId: 'int-1',
				unipileAccountId: 'acc-1',
			},
			{ db: {} as Database, actorId: 'agent-1', workspaceId: 'ws-1' },
		)
		return names
	}

	const registered: Record<string, () => string[]> = {
		slack: slackTools,
		[LINKEDIN]: linkedinTools,
	}

	for (const [provider, list] of Object.entries(registered)) {
		it(`${provider}: a write is in a group or marked as in no group, and a group tool exists`, () => {
			const tools = list()
			expect(tools.length).toBeGreaterThan(5)
			const noGroup = NO_GROUP_TOOLS[provider] ?? []
			const unplaced = tools.filter(
				(t) =>
					classifyLevel(provider, t) !== 'read' &&
					!groupOfTool(provider, t) &&
					!noGroup.includes(verbOf(t)),
			)
			expect(unplaced).toEqual([])
			// A tool that was renamed or removed drops out of its group, so each one must still exist.
			const verbs = new Set(tools.map(verbOf))
			for (const group of groupsOf(provider)) {
				for (const tool of group.tools) expect(verbs.has(tool), `${group.key}: ${tool}`).toBe(true)
			}
			for (const tool of noGroup) expect(verbs.has(tool), tool).toBe(true)
		})
	}
})

describe('effectiveLevel with groups', () => {
	const level = (i: LevelInputs, verb: string) => effectiveLevel(i, prefixed(verb))

	it('uses the integration level for a tool in no group and for a group nobody set', () => {
		expect(level(inputs(LINKEDIN, 'read'), 'publish_post')).toBe('read')
		expect(level(inputs(LINKEDIN, 'read_write'), 'publish_post')).toBe('read_write')
		const posts = inputs(LINKEDIN, 'read', { posts: 'read_write' })
		expect(level(posts, 'send_message')).toBe('read')
		expect(level(posts, 'get_profile')).toBe('read')
		// A group on another provider is never matched.
		expect(
			effectiveLevel(inputs('slack', 'read', { posts: 'read_write' }), 'slack_send_message'),
		).toBe('read')
		// The integration as a whole has the integration level.
		expect(effectiveLevel(posts, null)).toBe('read')
	})

	it('lets a group sit above the integration level', () => {
		const i = inputs(LINKEDIN, 'draft', { posts: 'read_write' })
		expect(level(i, 'publish_post')).toBe('read_write')
		expect(level(i, 'edit_post')).toBe('read_write')
		expect(level(i, 'send_message')).toBe('draft')
	})

	it('lets a group sit below the integration level', () => {
		const i = inputs(LINKEDIN, 'read_write', { messages: 'read' })
		expect(level(i, 'send_message')).toBe('read')
		expect(level(i, 'reply')).toBe('read')
		expect(level(i, 'publish_post')).toBe('read_write')
	})

	it('has no group levels at all when the inputs carry none, as for a row nobody set groups on', () => {
		for (const saved of ['read', 'draft', 'read_write'] as const) {
			expect(level(inputs(LINKEDIN, saved), 'publish_post')).toBe(saved)
			expect(effectiveLevel(inputs('gmail', saved), 'gmail_send_email')).toBe(saved)
		}
	})

	it('lifts the integration level for a chat Allow and never raises a group a person set', () => {
		const i = inputs(LINKEDIN, 'read', { messages: 'read' }, { chatAllowed: true })
		// LinkedIn sends through Draft tools, so an Allow lifts to Draft: a post follows it, a blocked message does not.
		expect(level(i, 'publish_post')).toBe('draft')
		expect(level(i, 'send_message')).toBe('read')
		// A group set above the lift is not lowered either.
		const gmail = inputs('gmail', 'read', { send: 'read_write' }, { chatAllowed: true })
		expect(effectiveLevel(gmail, 'gmail_send_email')).toBe('read_write')
		expect(effectiveLevel(gmail, 'create_draft')).toBe('draft')
	})

	it('caps a group that sends at Draft in a flow in pilot, set or following Full', () => {
		const set = inputs(LINKEDIN, 'read', { posts: 'read_write' }, { inPilot: true })
		expect(level(set, 'publish_post')).toBe('draft')
		const following = inputs(LINKEDIN, 'read_write', {}, { inPilot: true })
		for (const verb of [
			'publish_post',
			'send_message',
			'comment_on_post',
			'send_connection_request',
		]) {
			expect(level(following, verb), verb).toBe('draft')
		}
		expect(
			effectiveLevel(inputs('gmail', 'read_write', {}, { inPilot: true }), 'gmail_send_email'),
		).toBe('draft')
	})

	it('leaves a group with no draft path, and any lower level, alone in a flow in pilot', () => {
		const i = inputs(
			LINKEDIN,
			'read_write',
			{ withdraw_delete: 'read_write', messages: 'read' },
			{ inPilot: true },
		)
		expect(level(i, 'delete_post')).toBe('read_write')
		expect(level(i, 'send_message')).toBe('read')
		// A tool in no group follows the provider, which has a draft path now, so Full caps to Draft.
		expect(level(i, 'get_profile')).toBe('draft')
		expect(
			effectiveLevel(inputs('slack', 'read_write', {}, { inPilot: true }), 'slack_delete_message'),
		).toBe('read_write')
		expect(level(inputs(LINKEDIN, 'read', {}, { inPilot: true }), 'publish_post')).toBe('read')
	})

	it('ignores groups on a saved key or login', () => {
		const i = inputs(LINKEDIN, 'read_write', { posts: 'read' }, { keychain: true })
		expect(level(i, 'publish_post')).toBe('read_write')
	})
})

describe('GitHub groups change no decision for an agent that does not set them', () => {
	const ALL_TOOLS = [...GITHUB_READ_TOOLS, ...GITHUB_WRITE_TOOLS]
	const SEEDED: LevelInputs['groups'] = Object.fromEntries(
		groupsOf('github').map((g) => [g.key, 'read_write' as const]),
	)

	for (const saved of ['none', 'read', 'read_write'] as const) {
		it(`reads every GitHub tool at the saved level ${saved} when no group is set`, () => {
			for (const tool of ALL_TOOLS) {
				expect(effectiveLevel(inputs('github', saved), tool), tool).toBe(saved)
			}
		})
	}

	it('keeps a pipeline agent seeded at Full on every group at Full, as at the integration level', () => {
		for (const tool of ALL_TOOLS) {
			expect(effectiveLevel(inputs('github', 'read_write', SEEDED), tool), tool).toBe(
				effectiveLevel(inputs('github', 'read_write'), tool),
			)
		}
	})

	it('keeps a seeded pipeline agent at Full even in a flow in pilot, since no group has a draft path', () => {
		for (const tool of ALL_TOOLS) {
			expect(
				effectiveLevel(inputs('github', 'read_write', SEEDED, { inPilot: true }), tool),
				tool,
			).toBe('read_write')
		}
	})

	it('lets a person lower one GitHub group and leaves the others and every read alone', () => {
		const groups: LevelInputs['groups'] = { pull_requests_merges: 'read' }
		expect(effectiveLevel(inputs('github', 'read_write', groups), 'merge_pull_request')).toBe(
			'read',
		)
		expect(effectiveLevel(inputs('github', 'read_write', groups), 'push_files')).toBe('read_write')
		expect(effectiveLevel(inputs('github', 'read_write', groups), 'get_file_contents')).toBe(
			'read_write',
		)
	})

	it('ignores GitHub groups at level none, and attaches the server at Read and Full as before', () => {
		const row = (access: AgentAccess) => ({
			providerMode: 'registered' as const,
			status: 'active',
			exposed: true,
			access,
		})
		expect(effectiveLevel(inputs('github', 'none', SEEDED), 'push_files')).toBe('none')
		for (const saved of ['read', 'read_write'] as const) {
			expect(attachesServer(row(effectiveLevel(inputs('github', saved, SEEDED), null)), true)).toBe(
				true,
			)
		}
		expect(attachesServer(row(effectiveLevel(inputs('github', 'none'), null)), true)).toBe(false)
	})
})

describe('group levels read from storage', () => {
	it('ignores a key for a group the code does not know, and every key on a provider without groups', () => {
		expect(
			effectiveGroupLevels(LINKEDIN, { posts: 'read_write', removed_group: 'read_write' }),
		).toEqual({ posts: 'read_write' })
		expect(effectiveGroupLevels('dinero', { posts: 'read_write' })).toEqual({})
		expect(effectiveGroupLevels(LINKEDIN, null)).toEqual({})
		expect(effectiveGroupLevels(LINKEDIN, ['posts'])).toEqual({})
	})

	it('reads a level the group cannot take as Read, never as open', () => {
		expect(
			effectiveGroupLevels(LINKEDIN, {
				withdraw_delete: 'draft',
				posts: 'full',
				messages: 'draft',
			}),
		).toEqual({ withdraw_delete: 'read', posts: 'read', messages: 'draft' })
	})
})

describe('checkGroupLevels', () => {
	it('accepts Read, Draft and Full on a group with a draft path', () => {
		for (const level of ['read', 'draft', 'read_write']) {
			expect(checkGroupLevels(LINKEDIN, { posts: level })).toEqual({
				ok: true,
				levels: { posts: level },
			})
		}
	})

	it('accepts Draft only where the group has a draft path', () => {
		expect(checkGroupLevels(LINKEDIN, { withdraw_delete: 'draft' })).toEqual({
			ok: false,
			group: 'withdraw_delete',
			reason: 'draft_unavailable',
		})
		expect(checkGroupLevels('slack', { reactions: 'draft' })).toMatchObject({
			ok: false,
			reason: 'draft_unavailable',
		})
		expect(checkGroupLevels('slack', { deletes: 'draft' })).toMatchObject({ ok: false })
		expect(checkGroupLevels('slack', { reactions: 'read', deletes: 'read_write' })).toEqual({
			ok: true,
			levels: { reactions: 'read', deletes: 'read_write' },
		})
	})

	it('refuses a value that is not a level, and none', () => {
		expect(checkGroupLevels(LINKEDIN, { posts: 'full' })).toMatchObject({
			ok: false,
			group: 'posts',
			reason: 'not_a_level',
		})
		expect(checkGroupLevels(LINKEDIN, { posts: 'none' })).toMatchObject({ ok: false })
		expect(checkGroupLevels(LINKEDIN, 'posts')).toMatchObject({ ok: false })
	})

	it('drops unknown group keys, so they follow the integration level', () => {
		expect(checkGroupLevels(LINKEDIN, { posts: 'read', stories: 'read_write' })).toEqual({
			ok: true,
			levels: { posts: 'read' },
		})
		expect(checkGroupLevels(LINKEDIN, { stories: 'read_write' })).toEqual({
			ok: true,
			levels: null,
		})
		expect(checkGroupLevels('dinero', { posts: 'read_write' })).toEqual({ ok: true, levels: null })
		expect(checkGroupLevels(LINKEDIN, null)).toEqual({ ok: true, levels: null })
	})
})

describe('the attach rule', () => {
	const row = (access: AgentAccess) => ({
		providerMode: 'registered' as const,
		status: 'active',
		exposed: true,
		access,
	})

	it('attaches LinkedIn at Read, where posts at Full are usable', () => {
		const i = inputs(LINKEDIN, 'read', { posts: 'read_write' })
		// The attach rule reads the integration as a whole, and the posts are usable behind it.
		expect(attachesServer(row(effectiveLevel(i, null)), true)).toBe(true)
		expect(effectiveLevel(i, prefixed('publish_post'))).toBe('read_write')
	})

	it('does not attach at level none, whatever the groups say', () => {
		// loadAgentLevels drops the groups at a saved level of none, so the inputs carry none.
		expect(attachesServer(row(effectiveLevel(inputs(LINKEDIN, 'none'), null)), true)).toBe(false)
	})
})

describe('the gateway and the tool list with groups', () => {
	it('lets a Resend own address send through at Full on its group, with the integration at Read', () => {
		const call = (groups: Record<string, 'read' | 'draft' | 'read_write'>, access: AgentAccess) =>
			decideToolCall({
				provider: 'resend',
				providerLabel: 'Resend',
				toolName: 'send-email',
				levels: levelsOf(inputs('resend', access, groups)),
			})
		expect(call({ own_address_email: 'read_write' }, 'read')).toMatchObject({ allowed: true })
		expect(call({ own_address_email: 'read' }, 'read_write')).toMatchObject({
			allowed: false,
			code: 'ACCESS_LEVEL',
		})
		// At Draft the group stays refused here until the send gate routes a draft (task 5).
		expect(call({ own_address_email: 'draft' }, 'read_write')).toMatchObject({ allowed: false })
		// Everything else on Resend follows the integration level.
		expect(
			decideToolCall({
				provider: 'resend',
				providerLabel: 'Resend',
				toolName: 'remove-segment',
				levels: levelsOf(inputs('resend', 'read', { own_address_email: 'read_write' })),
			}),
		).toMatchObject({ allowed: false })
		expect(call({}, 'none')).toMatchObject({ allowed: false })
	})

	it('lists a send tool as usable when its group allows it', () => {
		const list = (groups: Record<string, 'read' | 'draft' | 'read_write'>, access: AgentAccess) =>
			(
				annotateToolsList(
					{
						tools: [
							{ name: 'send-email', description: 'Send.' },
							{ name: 'remove-segment', description: 'Remove.' },
						],
					},
					{
						provider: 'resend',
						providerLabel: 'Resend',
						levels: levelsOf(inputs('resend', access, groups)),
					},
				).result.tools as Array<{ name: string; description: string }>
			).map((t) => [t.name, t.description.startsWith('[Unavailable')])
		expect(list({ own_address_email: 'read_write' }, 'read')).toEqual([
			['send-email', false],
			['remove-segment', true],
		])
		expect(list({ own_address_email: 'read' }, 'read_write')).toEqual([
			['send-email', true],
			['remove-segment', false],
		])
	})
})

describe('gateMcpServer with groups (through a real MCP client)', () => {
	async function connect(
		access: AgentAccess,
		groups: Record<string, 'read' | 'draft' | 'read_write'>,
	) {
		const server = new McpServer({ name: 'test', version: '0.0.0' })
		gateMcpServer(server, {
			db: {} as Database,
			workspaceId: 'ws-1',
			actorId: 'agent-1',
			integrationId: 'int-1',
			provider: 'slack',
			providerLabel: 'Slack',
			levels: levelsOf(inputs('slack', access, groups)),
		})
		const sent = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'sent' }] }))
		const deleted = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'deleted' }] }))
		const joined = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'joined' }] }))
		server.registerTool(
			'slack_send_message',
			{ description: 'Send.', inputSchema: { text: z.string() } },
			sent,
		)
		server.registerTool('slack_delete_message', { description: 'Delete.' }, deleted)
		server.registerTool('slack_join_channel', { description: 'Join.' }, joined)
		const client = new Client({ name: 'c', version: '0.0.0' })
		const [a, b] = InMemoryTransport.createLinkedPair()
		await Promise.all([server.connect(a), client.connect(b)])
		return { client, sent, deleted, joined }
	}

	beforeEach(() => recordEvent.mockClear())

	it('sends messages at Full on the group while the integration is at Read, and still refuses deletes', async () => {
		const { client, sent, deleted } = await connect('read', { messages: 'read_write' })
		expect(
			(await client.callTool({ name: 'slack_send_message', arguments: { text: 'hi' } })).isError,
		).toBeFalsy()
		const refused = await client.callTool({ name: 'slack_delete_message', arguments: {} })
		expect(refused.isError).toBe(true)
		expect(sent).toHaveBeenCalledOnce()
		expect(deleted).not.toHaveBeenCalled()
		const { tools } = await client.listTools()
		expect(tools.find((t) => t.name === 'slack_send_message')?.description).toBe('Send.')
		expect(tools.find((t) => t.name === 'slack_delete_message')?.description).toContain(
			'[Unavailable: needs Full access to Slack deletes; your access is "Read".]',
		)
	})

	it('refuses deletes at Read on the group while the integration is at Full, and names the group level', async () => {
		const { client, sent, deleted, joined } = await connect('read_write', { deletes: 'read' })
		expect((await client.callTool({ name: 'slack_delete_message', arguments: {} })).isError).toBe(
			true,
		)
		expect(deleted).not.toHaveBeenCalled()
		const refusal = (
			(await client.callTool({ name: 'slack_delete_message', arguments: {} })).content as Array<{
				text: string
			}>
		)[0]?.text
		// The refusal names the group and tells the agent to ask for just that group.
		expect(refusal).toContain('slack_delete_message needs Full access to Slack deletes')
		expect(refusal).toContain('Your access to Slack deletes is "Read"')
		expect(refusal).toContain('level "read" and groups { "deletes": "read_write" }')
		expect(recordEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				data: expect.objectContaining({ tool: 'slack_delete_message', access: 'read' }),
			}),
		)
		// A message and a join (in no group) follow the integration level.
		await client.callTool({ name: 'slack_send_message', arguments: { text: 'hi' } })
		await client.callTool({ name: 'slack_join_channel', arguments: {} })
		expect(sent).toHaveBeenCalledOnce()
		expect(joined).toHaveBeenCalledOnce()
	})

	it('ignores groups when the integration is at none', async () => {
		const { client, sent } = await connect('none', { messages: 'read_write' })
		expect(
			(await client.callTool({ name: 'slack_send_message', arguments: { text: 'hi' } })).isError,
		).toBe(true)
		expect(sent).not.toHaveBeenCalled()
	})
})
