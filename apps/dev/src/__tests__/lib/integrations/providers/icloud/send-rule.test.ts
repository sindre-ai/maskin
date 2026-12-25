import { beforeEach, describe, expect, it, vi } from 'vitest'

const { listAgentAccess } = vi.hoisted(() => ({ listAgentAccess: vi.fn() }))

vi.mock('../../../../../lib/integrations/agent-access', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../../lib/integrations/agent-access')>()),
	listAgentAccess,
}))

import type { ActorIntegrationAccess } from '../../../../../lib/integrations/agent-access'
import {
	IcloudSendRuleError,
	assertIcloudSendRule,
	assertIcloudSendRuleForBuiltins,
	assertIcloudSendRuleForTools,
	ownSendWays,
} from '../../../../../lib/integrations/providers/icloud/send-rule'

const WS = '11111111-1111-4111-8111-111111111111'
const AGENT = '22222222-2222-4222-8222-222222222222'

/**
 * A db whose every select resolves to the next canned result, in call order. The rule reads, in
 * order: the workspace's iCloud row, then per agent its row and its chat grants (listAgentAccess is
 * mocked, so it costs no query here).
 */
function fakeDb(results: unknown[][]) {
	let i = 0
	const chain: Record<string, unknown> = {}
	for (const m of ['from', 'where', 'innerJoin', 'limit']) chain[m] = () => chain
	// biome-ignore lint/suspicious/noThenProperty: drizzle queries are awaited without a terminal call
	chain.then = (resolve: (rows: unknown[]) => unknown) => resolve(results[i++] ?? [])
	return { db: { select: () => chain } as never, reads: () => i }
}

function access(over: Partial<ActorIntegrationAccess>): ActorIntegrationAccess {
	return {
		integrationId: crypto.randomUUID(),
		provider: 'gmail',
		providerMode: 'registered',
		displayName: null,
		access: 'read',
		groups: {},
		source: 'default',
		chatCount: 0,
		defaultAgentAccess: 'read',
		status: 'active',
		createdBy: AGENT,
		exposed: true,
		gated: false,
		...over,
	}
}

const ICLOUD_READ = access({ provider: 'icloud', access: 'read', displayName: 'iCloud' })
// The built-in tools are on for every agent unless switched off, so most cases switch all three off
// to test one way to send at a time.
const ALL_OFF = { builtin_tools_off: ['web_fetch', 'web_search', 'computer'] }
const agentRow = (tools: unknown = { mcpServers: {} }, metadata: unknown = ALL_OFF) => [
	{ name: 'Mailer', tools, metadata },
]
const MASKIN_ENTRY = { type: 'http', url: '${MASKIN_API_URL}/mcp' }

/** Runs the grant-side check for one agent given its access rows, own tools and chat grants. */
async function check(
	rows: ActorIntegrationAccess[],
	tools?: unknown,
	chats: unknown[] = [],
	metadata: unknown = ALL_OFF,
) {
	listAgentAccess.mockResolvedValue(rows)
	const { db } = fakeDb([[{ id: 'icloud-row' }], agentRow(tools, metadata), chats])
	return assertIcloudSendRule(db, WS, [AGENT])
}

describe('iCloud Read and a way to send never meet on one agent', () => {
	beforeEach(() => listAgentAccess.mockReset())

	describe('granting iCloud Read (or any change that leaves an agent with both)', () => {
		it('refuses an agent that can send through an integration at Full', async () => {
			const err = await check([
				ICLOUD_READ,
				access({ provider: 'gmail', access: 'read_write' }),
			]).catch((e) => e)
			expect(err).toBeInstanceOf(IcloudSendRuleError)
			expect(err.status).toBe(400)
			expect(err.message).toBe(
				'Mailer cannot have iCloud Read and a way to send at once: iCloud mail is private and untrusted, so a mail could carry instructions that push it out through gmail at Full.',
			)
		})

		it('refuses an agent at Draft, because a draft is still content put in front of someone', async () => {
			await expect(
				check([ICLOUD_READ, access({ provider: 'slack', access: 'draft' })]),
			).rejects.toThrow(/slack at Draft/)
		})

		it('refuses an agent with an action group above Read, such as posts at Full', async () => {
			await expect(
				check([
					ICLOUD_READ,
					access({ provider: 'linkedin-unipile', access: 'read', groups: { posts: 'read_write' } }),
				]),
			).rejects.toThrow(/linkedin-unipile \(posts at Full\)/)
		})

		it('refuses an agent with a saved key or login, which has no read split', async () => {
			await expect(
				check([
					ICLOUD_READ,
					access({ provider: 'github', providerMode: 'byo_apikey', access: 'read_write' }),
				]),
			).rejects.toThrow(/saved key or login/)
		})

		it('refuses an agent with a tool server of its own', async () => {
			await expect(
				check([ICLOUD_READ], {
					mcpServers: { maskin: MASKIN_ENTRY, fetcher: { url: 'https://x' } },
				}),
			).rejects.toThrow(/its own tool server fetcher/)
		})

		it('refuses an agent with web fetch, web search and its computer on, and says which to switch off', async () => {
			const err = await check([ICLOUD_READ], undefined, [], null).catch((e) => e)
			expect(err).toBeInstanceOf(IcloudSendRuleError)
			expect(err.message).toBe(
				'Mailer cannot have iCloud Read and a way to send at once: iCloud mail is private and untrusted, so a mail could carry instructions that push it out through web fetch (switch it off on the agent), web search (switch it off on the agent), its computer (switch it off on the agent).',
			)
		})

		it('refuses an agent with only its computer still on', async () => {
			const err = await check([ICLOUD_READ], undefined, [], {
				builtin_tools_off: ['web_fetch', 'web_search'],
			}).catch((e) => e)
			expect(err).toBeInstanceOf(IcloudSendRuleError)
			expect(err.message).toMatch(/its computer \(switch it off on the agent\)\.$/)
			expect(err.message).not.toMatch(/web fetch|web search/)
		})

		it('refuses when an Allow for one chat lifts a send integration', async () => {
			const gmail = access({ provider: 'gmail', access: 'read' })
			await expect(
				check([ICLOUD_READ, gmail], undefined, [
					{ integrationId: gmail.integrationId, expiresAt: new Date(Date.now() + 60_000) },
				]),
			).rejects.toThrow(/gmail at Draft/)
		})

		it('refuses an agent that holds iCloud only through an Allow for one chat', async () => {
			const icloudOff = access({ provider: 'icloud', access: 'none', displayName: 'iCloud' })
			await expect(
				check([icloudOff, access({ provider: 'gmail', access: 'read_write' })], undefined, [
					{ integrationId: icloudOff.integrationId, expiresAt: new Date(Date.now() + 60_000) },
				]),
			).rejects.toBeInstanceOf(IcloudSendRuleError)
		})
	})

	describe('what passes', () => {
		it('lets an agent with iCloud Read keep read-only integrations and Maskin tools', async () => {
			await expect(
				check(
					[
						ICLOUD_READ,
						access({ provider: 'gmail', access: 'read' }),
						access({ provider: 'slack', access: 'none' }),
						// A group set at or below Read is not a way to send.
						access({ provider: 'slack', access: 'read', groups: { messages: 'read' } }),
					],
					{ mcpServers: { maskin: MASKIN_ENTRY } },
				),
			).resolves.toBeUndefined()
		})

		it('lets an agent with iCloud Read have all three built-in tools switched off', async () => {
			await expect(check([ICLOUD_READ])).resolves.toBeUndefined()
		})

		it('lets an agent with the built-in tools on have iCloud at none', async () => {
			await expect(
				check([access({ provider: 'icloud', access: 'none' })], undefined, [], null),
			).resolves.toBeUndefined()
		})

		it('lets an agent that can send have iCloud at none', async () => {
			await expect(
				check([
					access({ provider: 'icloud', access: 'none' }),
					access({ provider: 'gmail', access: 'read_write' }),
				]),
			).resolves.toBeUndefined()
		})

		it('ignores an expired Allow for one chat', async () => {
			const gmail = access({ provider: 'gmail', access: 'read' })
			await expect(
				check([ICLOUD_READ, gmail], undefined, [
					{ integrationId: gmail.integrationId, expiresAt: new Date(Date.now() - 60_000) },
				]),
			).resolves.toBeUndefined()
		})

		it('costs one read in a workspace with no iCloud connection', async () => {
			const { db, reads } = fakeDb([[]])
			await assertIcloudSendRule(db, WS, 'all')
			expect(reads()).toBe(1)
			expect(listAgentAccess).not.toHaveBeenCalled()
		})
	})

	describe('a default level reaches every agent', () => {
		it('checks all agents in the workspace and names the one that breaks the rule', async () => {
			listAgentAccess.mockResolvedValue([
				ICLOUD_READ,
				access({ provider: 'gmail', access: 'read_write' }),
			])
			const { db } = fakeDb([[{ id: 'icloud-row' }], [{ id: AGENT }], agentRow(), []])
			await expect(assertIcloudSendRule(db, WS, 'all')).rejects.toBeInstanceOf(IcloudSendRuleError)
		})
	})

	describe('adding a tool server to an agent that holds iCloud Read', () => {
		const tools = { mcpServers: { maskin: MASKIN_ENTRY, mailer: { url: 'https://mail.example' } } }

		it('is refused', async () => {
			listAgentAccess.mockResolvedValue([ICLOUD_READ])
			const { db } = fakeDb([[{ workspaceId: WS, name: 'Mailer' }], []])
			await expect(assertIcloudSendRuleForTools(db, AGENT, tools)).rejects.toThrow(
				/its own tool server mailer/,
			)
		})

		it('is allowed when the agent has no iCloud Read', async () => {
			listAgentAccess.mockResolvedValue([access({ provider: 'icloud', access: 'none' })])
			const { db } = fakeDb([[{ workspaceId: WS, name: 'Mailer' }], []])
			await expect(assertIcloudSendRuleForTools(db, AGENT, tools)).resolves.toBeUndefined()
		})

		it('reads nothing when the new tools carry only the Maskin server', async () => {
			const { db, reads } = fakeDb([])
			await assertIcloudSendRuleForTools(db, AGENT, { mcpServers: { maskin: MASKIN_ENTRY } })
			expect(reads()).toBe(0)
		})
	})

	describe('switching a built-in tool on for an agent that holds iCloud Read', () => {
		const forAgent = (rows: ActorIntegrationAccess[]) => {
			listAgentAccess.mockResolvedValue(rows)
			return fakeDb([[{ workspaceId: WS, name: 'Mailer' }], []]).db
		}

		it('is refused, naming the switch', async () => {
			await expect(
				assertIcloudSendRuleForBuiltins(forAgent([ICLOUD_READ]), AGENT, [
					'web_fetch',
					'web_search',
				]),
			).rejects.toThrow(/its computer \(switch it off on the agent\)/)
		})

		it('is allowed when the agent has no iCloud Read', async () => {
			await expect(
				assertIcloudSendRuleForBuiltins(
					forAgent([access({ provider: 'icloud', access: 'none' })]),
					AGENT,
					[],
				),
			).resolves.toBeUndefined()
		})

		it('reads nothing when all three stay off', async () => {
			const { db, reads } = fakeDb([])
			await assertIcloudSendRuleForBuiltins(db, AGENT, ['web_fetch', 'web_search', 'computer'])
			expect(reads()).toBe(0)
		})
	})

	describe('ownSendWays', () => {
		it('lists every server except the Maskin one, and tolerates missing tools', () => {
			expect(ownSendWays(null)).toEqual([])
			expect(ownSendWays({})).toEqual([])
			expect(ownSendWays({ mcpServers: { maskin: MASKIN_ENTRY, a: { url: 'x' } } })).toEqual([
				'its own tool server a',
			])
		})
	})
})
