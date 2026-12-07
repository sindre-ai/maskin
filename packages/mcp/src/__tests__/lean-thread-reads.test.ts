import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Agent sessions read only what is new and get a receipt back from a write. Drives the real
// get_comments, get_objects, update_objects, create_objects and create_comment handlers with
// fetch stubbed, and checks the default for a caller that draws widgets stays as it was.
vi.mock('@modelcontextprotocol/ext-apps/server', () => ({
	registerAppTool: vi.fn(),
	registerAppResource: vi.fn(),
	RESOURCE_MIME_TYPE: 'text/html',
}))
vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
	// Plain classes, not vi.fn(): vi.restoreAllMocks() in afterEach would wipe a vi.fn implementation.
	McpServer: class {
		registerResource() {}
		connect() {}
	},
	ResourceTemplate: class {},
}))
vi.mock('node:fs', () => ({
	readFileSync: vi.fn().mockReturnValue('<html>mock</html>'),
}))

import { registerAppTool } from '@modelcontextprotocol/ext-apps/server'
import { commentReceipt, slimObjectEvents, wantsReceipt } from '../bulk-reply'
import { createMcpServer } from '../server'
import { tools } from '../tools'

const WS = '00000000-0000-0000-0000-0000000000aa'
const OBJECT_ID = '550e8400-e29b-41d4-a716-446655440000'
const BODY = 'a long body '.repeat(200)

const objectRow = {
	id: OBJECT_ID,
	type: 'task',
	title: 'A task',
	status: 'todo',
	content: BODY,
	metadata: { notes: BODY },
	workspaceId: WS,
	updatedAt: '2026-12-03T10:00:00.000Z',
}

const bodyChange = {
	field: 'content',
	old: 'Brief … [900 more characters cut]',
	new: 'Brief … [950 more characters cut]',
}
const events = [
	{
		id: 30,
		workspaceId: WS,
		actorId: 'a-1',
		action: 'updated',
		entityType: 'task',
		entityId: OBJECT_ID,
		data: { changes: [bodyChange, { field: 'status', old: 'todo', new: 'done' }] },
		description: 'updated content',
	},
	{
		id: 20,
		workspaceId: WS,
		actorId: 'a-1',
		action: 'commented',
		entityType: 'object',
		entityId: OBJECT_ID,
		data: { content: 'hello', parentEventId: 10 },
	},
	{
		id: 10,
		workspaceId: WS,
		actorId: 'a-1',
		action: 'created',
		entityType: 'task',
		entityId: OBJECT_ID,
		data: {},
	},
]

const commentRow = {
	id: 31,
	workspaceId: WS,
	actorId: 'a-1',
	action: 'commented',
	entityType: 'object',
	entityId: OBJECT_ID,
	createdAt: '2026-12-03T10:01:00.000Z',
	data: { content: BODY, parentEventId: 10, mentions: ['a-2'] },
}

let urls: string[] = []

function mockApi() {
	urls = []
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const url = String(input)
		urls.push(url)
		const path = url.replace('http://localhost:3000', '').split('?')[0]
		const method = String(init?.method ?? 'GET')
		const respond = (body: unknown) => new Response(JSON.stringify(body))
		if (path === `/api/objects/${OBJECT_ID}/graph`) {
			return respond({ object: objectRow, relationships: [], connected_objects: [], events })
		}
		if (path === '/api/graph') {
			return respond({ nodes: [{ ...objectRow, $id: 'n1' }], edges: [] })
		}
		if (method === 'POST' && path === '/api/events') return respond(commentRow)
		if (path === '/api/events/history') return respond([commentRow])
		if (path === `/api/objects/${OBJECT_ID}`) return respond(objectRow)
		return respond([])
	})
}

function handlersFor(config: { omitHeroCard?: boolean }) {
	const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
	vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
		handlers.set(name as string, handler as (args: Record<string, unknown>) => Promise<unknown>)
	})
	createMcpServer({
		apiBaseUrl: 'http://localhost:3000',
		apiKey: 'ank_testkey',
		defaultWorkspaceId: WS,
		webAppBaseUrl: 'https://maskin.io',
		telemetrySink: () => {},
		...config,
	})
	return async (name: string, args: Record<string, unknown>) => {
		const handler = handlers.get(name)
		if (!handler) throw new Error(`Handler ${name} not registered`)
		return (await handler({ workspace_id: WS, ...args })) as {
			content: Array<{ text: string }>
		}
	}
}

const parse = (reply: { content: Array<{ text: string }> }) => JSON.parse(reply.content[0].text)

describe('bulk-reply receipt helpers', () => {
	it('wantsReceipt is true only for an agent session that did not ask for the whole record', () => {
		expect(wantsReceipt({ omitHeroCard: true })).toBe(true)
		expect(wantsReceipt({ omitHeroCard: true }, true)).toBe(false)
		expect(wantsReceipt({})).toBe(false)
	})

	it('commentReceipt keeps the id, place, time, parent and unresolved mentions, not the text', () => {
		expect(commentReceipt({ ...commentRow, unresolved_mentions: ['x'] })).toEqual({
			id: 31,
			entityId: OBJECT_ID,
			createdAt: '2026-12-03T10:01:00.000Z',
			unresolved_mentions: ['x'],
			parentEventId: 10,
		})
	})

	it('slimObjectEvents drops the repeated ids and the body previews, keeps other changes', () => {
		const [first, second] = slimObjectEvents(events) as Array<Record<string, unknown>>
		expect(first).not.toHaveProperty('workspaceId')
		expect(first).not.toHaveProperty('entityId')
		expect((first.data as { changes: unknown[] }).changes).toEqual([
			{ field: 'content' },
			{ field: 'status', old: 'todo', new: 'done' },
		])
		expect(second.data).toEqual(events[1].data)
	})
})

describe('get_comments since', () => {
	afterEach(() => vi.restoreAllMocks())

	it('accepts since and rejects zero or a non-integer', () => {
		const schema = tools.get_comments.inputSchema
		expect(schema.parse({ entity_id: OBJECT_ID, since: 12 }).since).toBe(12)
		expect(schema.parse({ entity_id: OBJECT_ID }).since).toBeUndefined()
		expect(() => schema.parse({ entity_id: OBJECT_ID, since: 0 })).toThrow()
		expect(() => schema.parse({ entity_id: OBJECT_ID, since: 1.5 })).toThrow()
	})

	it('passes since to the events history and leaves it out when not asked', async () => {
		mockApi()
		const call = handlersFor({})
		await call('get_comments', { entity_id: OBJECT_ID, since: 25 })
		expect(urls.find((u) => u.includes('/api/events/history'))).toContain('since=25')
		urls = []
		await call('get_comments', { entity_id: OBJECT_ID })
		expect(urls.find((u) => u.includes('/api/events/history'))).not.toContain('since=')
	})
})

describe('get_objects events', () => {
	beforeEach(() => mockApi())
	afterEach(() => vi.restoreAllMocks())

	const eventsOf = async (config: { omitHeroCard?: boolean }, extra: Record<string, unknown>) => {
		const call = handlersFor(config)
		const reply = await call('get_objects', { ids: [OBJECT_ID], include: ['events'], ...extra })
		return parse(reply)[0].result.events as Array<{ id: number }>
	}

	it('events_since keeps only newer events and events_limit only the newest', async () => {
		expect((await eventsOf({}, { events_since: 10 })).map((e) => e.id)).toEqual([30, 20])
		expect((await eventsOf({}, { events_limit: 1 })).map((e) => e.id)).toEqual([30])
		expect((await eventsOf({}, {})).map((e) => e.id)).toEqual([30, 20, 10])
	})

	it('an agent session gets slim events, a widget caller the full rows', async () => {
		const [agent] = await eventsOf({ omitHeroCard: true }, {})
		const [widget] = await eventsOf({}, {})
		expect(agent).not.toHaveProperty('entityId')
		expect(widget).toHaveProperty('entityId')
	})
})

describe('write receipts', () => {
	beforeEach(() => mockApi())
	afterEach(() => vi.restoreAllMocks())

	it('update_objects: an agent gets id, title, status, url, updatedAt; full_reply brings the row back', async () => {
		const call = handlersFor({ omitHeroCard: true })
		const updates = [{ id: OBJECT_ID, status: 'done' }]
		const [receipt] = parse(await call('update_objects', { updates })).results
		expect(receipt.result).toMatchObject({
			id: OBJECT_ID,
			type: 'task',
			title: 'A task',
			status: 'todo',
			updatedAt: '2026-12-03T10:00:00.000Z',
			url: expect.stringContaining(OBJECT_ID),
		})
		expect(JSON.stringify(receipt.result)).not.toContain(BODY)
		const [full] = parse(await call('update_objects', { updates, full_reply: true })).results
		expect(full.result.content).toBe(BODY)
	})

	it('update_objects: a widget caller keeps the full row', async () => {
		const call = handlersFor({})
		const [first] = parse(
			await call('update_objects', { updates: [{ id: OBJECT_ID, status: 'done' }] }),
		).results
		expect(first.result.content).toBe(BODY)
	})

	it('create_objects: an agent gets no bodies back, full_reply keeps them', async () => {
		const call = handlersFor({ omitHeroCard: true })
		const nodes = [{ $id: 'n1', type: 'task', title: 'A task' }]
		const slim = parse(await call('create_objects', { nodes, edges: [] }))
		expect(slim.nodes[0]).not.toHaveProperty('content')
		expect(slim.nodes[0].id).toBe(OBJECT_ID)
		const full = parse(await call('create_objects', { nodes, edges: [], full_reply: true }))
		expect(full.nodes[0].content).toBe(BODY)
	})

	it('create_comment: an agent gets a receipt, full_reply the whole comment, and the flag is not sent on', async () => {
		const call = handlersFor({ omitHeroCard: true })
		const args = { entity_id: OBJECT_ID, content: 'hi' }
		const receipt = parse(await call('create_comment', args))
		expect(receipt).toMatchObject({
			id: 31,
			entityId: OBJECT_ID,
			createdAt: '2026-12-03T10:01:00.000Z',
			parentEventId: 10,
		})
		expect(receipt.data).toBeUndefined()
		const full = parse(await call('create_comment', { ...args, full_reply: true }))
		expect(full.data.content).toBe(BODY)
		const posts = vi
			.mocked(globalThis.fetch)
			.mock.calls.filter(([, init]) => init?.method === 'POST')
		for (const [, init] of posts) expect(String(init?.body)).not.toContain('full_reply')
	})
})
