import type { Database } from '@maskin/db'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { row } from '../mandates/helpers'

vi.mock('../../../lib/mandates/resolver', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../lib/mandates/resolver')>()),
	...(await import('../mandates/resolver-mocks')).noProtections,
}))
vi.mock('../../../lib/mandates/record', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../lib/mandates/record')>()),
	...(await import('../mandates/resolver-mocks')).noRecords,
}))
vi.mock('../../../lib/events/record-event', () => ({ recordEvent: vi.fn(async () => {}) }))

const loadMandateRows = vi.fn()
vi.mock('@mandat/api/store', () => ({ loadCapabilityGrants: vi.fn(async () => []) }))
// These cases use a workspace that has not moved to grants, so the gate reads the old rules.
vi.mock('../../../lib/mandates/moved-marker', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../lib/mandates/moved-marker')>()),
	readsGrants: async () => false,
}))
vi.mock('../../../lib/mandates/rows', () => ({
	loadMandateRows: (...a: unknown[]) => loadMandateRows(...a),
}))

const holdOutsideFlow = vi.fn()
const checkPilotHold = vi.fn()
vi.mock('../../../lib/pilot-hold', () => ({
	holdOutsideFlow: (...a: unknown[]) => holdOutsideFlow(...a),
	checkPilotHold: (...a: unknown[]) => checkPilotHold(...a),
}))

// Rehearsal is its own gate, covered by its own tests: here it is switched off, so these cases
// pin the rule and pilot paths only.
vi.mock('../../../lib/rehearsal/capture', () => ({
	rehearseTool: async () => ({ recorded: false }),
	rehearseSend: async () => ({ recorded: false }),
	RehearsalCapped: class extends Error {},
	RehearsalUnavailable: class extends Error {},
}))

import { type AgentAccess, flatLevels } from '../../../lib/integrations/agent-access'
import { gateMcpServer } from '../../../lib/integrations/tool-gate'
import { toolRowKind } from '../../../lib/mandates/tool-call'

const HOLD_MESSAGE = 'A rule in this workspace asks a person first. A card is waiting.'

describe('gateMcpServer: rules and the hold outside a flow', () => {
	// null means no session (a person chatting); undefined would fall back to the default.
	async function connect(access: AgentAccess, sessionId: string | null = 'session-1') {
		const server = new McpServer({ name: 'test', version: '0.0.0' })
		gateMcpServer(server, {
			db: {} as Database,
			workspaceId: 'ws-1',
			actorId: 'agent-1',
			integrationId: 'int-1',
			provider: 'linear',
			providerLabel: 'Linear',
			levels: flatLevels(access, 'linear'),
			sessionId: sessionId ?? undefined,
		})
		const reads = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'issues' }] }))
		const writes = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'created' }] }))
		server.registerTool(
			'list_issues',
			{ description: 'List issues.', inputSchema: { q: z.string().optional() } },
			reads,
		)
		server.registerTool(
			'create_issue',
			{ description: 'Create an issue.', inputSchema: { title: z.string() } },
			writes,
		)
		const client = new Client({ name: 'c', version: '0.0.0' })
		const [a, b] = InMemoryTransport.createLinkedPair()
		await Promise.all([server.connect(a), client.connect(b)])
		return { client, reads, writes }
	}

	const write = (client: Client) =>
		client.callTool({ name: 'create_issue', arguments: { title: 'Fix login' } })

	beforeEach(() => {
		loadMandateRows.mockReset().mockResolvedValue([])
		holdOutsideFlow.mockReset().mockResolvedValue({ held: false })
		checkPilotHold.mockReset().mockResolvedValue({ held: false })
	})

	it('changes nothing when the workspace has no rows: the write runs and nothing is held', async () => {
		const { client, writes } = await connect('read_write')
		expect((await write(client)).isError).toBeFalsy()
		expect(writes).toHaveBeenCalledOnce()
		expect(holdOutsideFlow).not.toHaveBeenCalled()
	})

	it('holds a write that a rule asks about, with the exact call, and never runs it', async () => {
		loadMandateRows.mockResolvedValue([row({ kind: toolRowKind('linear'), tier: 'ask' })])
		holdOutsideFlow.mockResolvedValue({ held: true, message: HOLD_MESSAGE })
		const { client, writes } = await connect('read_write')
		const res = await write(client)
		expect(res.isError).toBe(true)
		expect(JSON.stringify(res.content)).toContain(HOLD_MESSAGE)
		expect(writes).not.toHaveBeenCalled()
		expect(holdOutsideFlow).toHaveBeenCalledOnce()
		expect(holdOutsideFlow).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				workspaceId: 'ws-1',
				agentId: 'agent-1',
				sessionId: 'session-1',
				tool: 'linear__create_issue',
				args: { title: 'Fix login' },
			}),
		)
	})

	it('runs the write once a person has approved the exact call', async () => {
		loadMandateRows.mockResolvedValue([row({ kind: toolRowKind('linear'), tier: 'ask' })])
		holdOutsideFlow.mockResolvedValue({ held: false })
		const { client, writes } = await connect('read_write')
		expect((await write(client)).isError).toBeFalsy()
		expect(writes).toHaveBeenCalledOnce()
	})

	it('does not look at the rules for a read', async () => {
		loadMandateRows.mockResolvedValue([row({ kind: toolRowKind('linear'), tier: 'ask' })])
		const { client, reads } = await connect('read_write')
		expect((await client.callTool({ name: 'list_issues', arguments: {} })).isError).toBeFalsy()
		expect(reads).toHaveBeenCalledOnce()
		expect(loadMandateRows).not.toHaveBeenCalled()
		expect(holdOutsideFlow).not.toHaveBeenCalled()
	})

	it('does not hold a person chatting, who has no session to link a card task to', async () => {
		loadMandateRows.mockResolvedValue([row({ kind: toolRowKind('linear'), tier: 'ask' })])
		const { client, writes } = await connect('read_write', null)
		expect((await write(client)).isError).toBeFalsy()
		expect(writes).toHaveBeenCalledOnce()
		expect(loadMandateRows).not.toHaveBeenCalled()
		expect(holdOutsideFlow).not.toHaveBeenCalled()
	})

	it('holds the call when the rules cannot be read, and runs nothing', async () => {
		loadMandateRows.mockRejectedValue(new Error('db down'))
		const { client, writes } = await connect('read_write')
		const res = await write(client)
		expect(res.isError).toBe(true)
		expect(JSON.stringify(res.content)).toContain('rules for it could not be read')
		expect(writes).not.toHaveBeenCalled()
		expect(holdOutsideFlow).not.toHaveBeenCalled()
	})

	it('asks the rules before the pilot hold, and skips the pilot hold when a rule holds', async () => {
		loadMandateRows.mockResolvedValue([row({ kind: toolRowKind('linear'), tier: 'ask' })])
		holdOutsideFlow.mockResolvedValue({ held: true, message: HOLD_MESSAGE })
		const { client } = await connect('read_write')
		await write(client)
		expect(checkPilotHold).not.toHaveBeenCalled()
	})

	it('still applies the pilot hold when no rule asks', async () => {
		checkPilotHold.mockResolvedValue({ held: true, message: 'Held in pilot.' })
		const { client, writes } = await connect('read_write')
		const res = await write(client)
		expect(res.isError).toBe(true)
		expect(JSON.stringify(res.content)).toContain('Held in pilot.')
		expect(writes).not.toHaveBeenCalled()
		expect(checkPilotHold).toHaveBeenCalledOnce()
	})

	it('lets a Draft agent save a draft in a session with no rule rows, with no card and no hold', async () => {
		const server = new McpServer({ name: 'test', version: '0.0.0' })
		gateMcpServer(server, {
			db: {} as Database,
			workspaceId: 'ws-1',
			actorId: 'agent-1',
			integrationId: 'int-1',
			provider: 'gmail',
			providerLabel: 'Gmail',
			levels: flatLevels('draft', 'gmail'),
			sessionId: 'session-1',
		})
		const saves = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'saved' }] }))
		server.registerTool(
			'create_draft',
			{ description: 'Save a draft.', inputSchema: { subject: z.string() } },
			saves,
		)
		const client = new Client({ name: 'c', version: '0.0.0' })
		const [a, b] = InMemoryTransport.createLinkedPair()
		await Promise.all([server.connect(a), client.connect(b)])

		const res = await client.callTool({ name: 'create_draft', arguments: { subject: 'Hello' } })

		expect(res.isError).toBeFalsy()
		expect(saves).toHaveBeenCalledOnce()
		expect(holdOutsideFlow).not.toHaveBeenCalled()
	})

	it('leaves a read-only agent to the access refusal, with no rule lookup', async () => {
		const { client, writes } = await connect('read')
		const res = await write(client)
		expect(res.isError).toBe(true)
		expect(JSON.stringify(res.content)).toContain('needs Full access to Linear')
		expect(writes).not.toHaveBeenCalled()
		expect(loadMandateRows).not.toHaveBeenCalled()
	})
})
