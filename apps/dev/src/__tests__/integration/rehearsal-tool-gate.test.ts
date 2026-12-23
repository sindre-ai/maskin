import { randomUUID } from 'node:crypto'
import type { Database } from '@maskin/db'
import { events, checkEvalCases, triggers } from '@maskin/db/schema'
import { GATE_DECISION_ACTION } from '@maskin/shared'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { flatLevels } from '../../lib/integrations/agent-access'
import { gateMcpServer } from '../../lib/integrations/tool-gate'
import {
	buildTrigger,
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertSession,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * The capture at the hosted tool gate, end to end: a real database, the real capture module and
 * the real mandate rules, so a write under a rehearsing flow is proven to be recorded instead of
 * run. The unit file for the gate mocks the capture out, so this is the one test that runs it.
 */
async function setupFlow(rehearsal: boolean) {
	const ws = await insertWorkspace(db, getTestActorId())
	const agent = await insertActor(db, { type: 'agent', name: 'Rehearsal agent' })
	await ensureWorkspaceMember(db, ws.id, agent.id)
	const [trigger] = await db
		.insert(triggers)
		.values(buildTrigger({ workspaceId: ws.id, targetActorId: agent.id, createdBy: agent.id }))
		.returning()
	const flow = await insertObject(db, ws.id, getTestActorId(), {
		type: 'loop',
		title: 'Weekly outreach',
		status: 'active',
		metadata: { trigger_ids: [trigger.id], rehearsal },
	})
	const session = await insertSession(db, ws.id, agent.id, agent.id, {
		triggerId: trigger.id,
		status: 'running',
	})
	return { ws, agent, flow, session }
}

/** A gated MCP server with one write tool, connected to an in-memory client. */
async function connect(s: Awaited<ReturnType<typeof setupFlow>>) {
	const server = new McpServer({ name: 'test', version: '0.0.0' })
	gateMcpServer(server, {
		db: db as Database,
		workspaceId: s.ws.id,
		actorId: s.agent.id,
		integrationId: randomUUID(),
		provider: 'linear',
		providerLabel: 'Linear',
		levels: flatLevels('read_write', 'linear'),
		sessionId: s.session.id,
	})
	const creates = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'created' }] }))
	server.registerTool(
		'create_issue',
		{ description: 'Create an issue.', inputSchema: { title: z.string() } },
		creates,
	)
	const client = new Client({ name: 'c', version: '0.0.0' })
	const [a, b] = InMemoryTransport.createLinkedPair()
	await Promise.all([server.connect(a), client.connect(b)])
	return { client, creates }
}

const write = (client: Client) =>
	client.callTool({ name: 'create_issue', arguments: { title: 'Fix login' } })

describe('a rehearsing flow at the hosted tool gate', () => {
	it('records the write and its exact call instead of running it, keyed to a pending case', async () => {
		const s = await setupFlow(true)
		const { client, creates } = await connect(s)

		const res = await write(client)

		const text = (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? ''
		expect(text).toContain('Recorded, not sent')
		expect(creates).not.toHaveBeenCalled()

		const [caseRow] = await db
			.select()
			.from(checkEvalCases)
			.where(and(eq(checkEvalCases.workspaceId, s.ws.id), eq(checkEvalCases.source, 'rehearsal')))
		expect(caseRow?.personVerdict).toBe('pending')
		expect(caseRow?.tool).toBe('create_issue')
		expect(caseRow?.flowId).toBe(s.flow.id)
		expect(caseRow?.proposedText).toBe(JSON.stringify({ title: 'Fix login' }, null, 2))
		expect(caseRow?.decisionEventId).not.toBeNull()

		const [decision] = await db
			.select({ data: events.data })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, s.ws.id),
					eq(events.action, GATE_DECISION_ACTION),
					eq(events.actorId, s.agent.id),
				),
			)
		expect((decision?.data as { rehearsed?: boolean }).rehearsed).toBe(true)
	})

	it('runs the same write when the flow is not rehearsing', async () => {
		const s = await setupFlow(false)
		const { client, creates } = await connect(s)

		const res = await write(client)

		expect(res.isError).toBeFalsy()
		expect(creates).toHaveBeenCalledOnce()
		const cases = await db
			.select()
			.from(checkEvalCases)
			.where(eq(checkEvalCases.workspaceId, s.ws.id))
		expect(cases).toHaveLength(0)
	})
})
