import type { Database } from '@maskin/db'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { row } from '../mandates/helpers'

const followUp = vi.fn(async (..._a: unknown[]) => ({ eventId: 9 }))
vi.mock('../../../lib/mandates/resolver', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../lib/mandates/resolver')>()),
	...(await import('../mandates/resolver-mocks')).noProtections,
}))
vi.mock('../../../lib/mandates/record', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../lib/mandates/record')>()),
	...(await import('../mandates/resolver-mocks')).noRecords,
	recordGateFollowUp: (...a: unknown[]) => followUp(...a),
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
vi.mock('../../../lib/pilot-hold', () => ({
	holdOutsideFlow: (...a: unknown[]) => holdOutsideFlow(...a),
	checkPilotHold: vi.fn(async () => ({ held: false })),
}))
vi.mock('../../../lib/rehearsal/capture', () => ({
	rehearseTool: async () => ({ recorded: false }),
	rehearseSend: async () => ({ recorded: false }),
	RehearsalCapped: class extends Error {},
	RehearsalUnavailable: class extends Error {},
}))

import { flatLevels } from '../../../lib/integrations/agent-access'
import { gateMcpServer } from '../../../lib/integrations/tool-gate'
import { toolRowKind } from '../../../lib/mandates/tool-call'

type Result = Record<string, unknown>

/** The one outcome follow-up the door wrote, as its payload. */
function endings() {
	return followUp.mock.calls.map((c) => (c[1] as { payload: Record<string, unknown> }).payload)
}

describe('gateMcpServer: the ending of a gated call', () => {
	async function connect(tool: () => Promise<Result>) {
		const server = new McpServer({ name: 'test', version: '0.0.0' })
		gateMcpServer(server, {
			db: {} as Database,
			workspaceId: 'ws-1',
			actorId: 'agent-1',
			integrationId: 'int-1',
			provider: 'linear',
			providerLabel: 'Linear',
			levels: flatLevels('read_write', 'linear'),
			sessionId: 'session-1',
		})
		server.registerTool(
			'create_issue',
			{ description: 'Create an issue.', inputSchema: { title: z.string() } },
			tool as never,
		)
		const client = new Client({ name: 'c', version: '0.0.0' })
		const [a, b] = InMemoryTransport.createLinkedPair()
		await Promise.all([server.connect(a), client.connect(b)])
		return client
	}
	const call = (client: Client) =>
		client.callTool({ name: 'create_issue', arguments: { title: 'Fix login' } })

	beforeEach(() => {
		followUp.mockClear()
		loadMandateRows.mockReset().mockResolvedValue([])
		holdOutsideFlow.mockReset().mockResolvedValue({ held: false })
	})

	it('done with a reference: verified, with the tool’s own reference and no text', async () => {
		const client = await connect(async () => ({
			content: [{ type: 'text', text: 'Created issue about the secret login fix' }],
			structuredContent: { id: 'ISS-42', title: 'Fix login' },
		}))
		expect((await call(client)).isError).toBeFalsy()
		expect(endings()).toEqual([
			{ kind: 'outcome', outcome: 'done', done: 'verified', reference: 'ISS-42' },
		])
		// The follow-up is filed under the decision the resolver made (the mocked record's id).
		expect(followUp.mock.calls[0]?.[1]).toMatchObject({ decisionEventId: 1, actorId: 'agent-1' })
		expect(JSON.stringify(followUp.mock.calls)).not.toContain('secret login fix')
		expect(JSON.stringify(followUp.mock.calls)).not.toContain('Fix login')
	})

	it('done without a reference: unverified, never shown as done for certain', async () => {
		const client = await connect(async () => ({ content: [{ type: 'text', text: 'ok' }] }))
		expect((await call(client)).isError).toBeFalsy()
		expect(endings()).toEqual([{ kind: 'outcome', outcome: 'done', done: 'unverified' }])
	})

	it('failed: the tool answered with an error', async () => {
		const client = await connect(async () => ({
			isError: true,
			content: [{ type: 'text', text: 'Linear said no for a private reason' }],
		}))
		expect((await call(client)).isError).toBe(true)
		expect(endings()).toEqual([{ kind: 'outcome', outcome: 'failed', done: 'unverified' }])
		expect(JSON.stringify(followUp.mock.calls)).not.toContain('private reason')
	})

	it('failed: the tool threw, and the error still reaches the caller', async () => {
		const client = await connect(async () => {
			throw new Error('boom')
		})
		expect((await call(client)).isError).toBe(true)
		expect(endings()).toEqual([{ kind: 'outcome', outcome: 'failed', done: 'unverified' }])
	})

	it('refused: a rule refuses the call, and the tool never runs', async () => {
		loadMandateRows.mockResolvedValue([row({ kind: toolRowKind('linear'), tier: 'refuse' })])
		const tool = vi.fn(async () => ({ content: [] }))
		const client = await connect(tool as never)
		const res = await call(client)
		// Whatever the tier maps to (refuse, or ask then held), the tool did not run and one ending
		// says so.
		expect(res.isError).toBe(true)
		expect(tool).not.toHaveBeenCalled()
		expect(endings()).toHaveLength(1)
		expect(['refused', 'held']).toContain(endings()[0]?.outcome)
		expect(endings()[0]?.done).toBe('unverified')
	})

	it('held: a person is asked, and the call writes one held ending', async () => {
		loadMandateRows.mockResolvedValue([row({ kind: toolRowKind('linear'), tier: 'ask' })])
		holdOutsideFlow.mockResolvedValue({ held: true, message: 'A card is waiting.' })
		const tool = vi.fn(async () => ({ content: [] }))
		const client = await connect(tool as never)
		expect((await call(client)).isError).toBe(true)
		expect(tool).not.toHaveBeenCalled()
		expect(endings()).toEqual([{ kind: 'outcome', outcome: 'held', done: 'unverified' }])
	})
})
