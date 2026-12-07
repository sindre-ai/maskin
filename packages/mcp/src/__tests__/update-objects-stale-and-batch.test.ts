import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@modelcontextprotocol/ext-apps/server', () => ({
	registerAppTool: vi.fn(),
	registerAppResource: vi.fn(),
	RESOURCE_MIME_TYPE: 'text/html',
}))

vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
	McpServer: vi.fn().mockImplementation(() => ({ registerResource: vi.fn(), connect: vi.fn() })),
	ResourceTemplate: vi.fn().mockImplementation(() => ({})),
}))

vi.mock('node:fs', () => ({
	readFileSync: vi.fn().mockReturnValue('<html>mock</html>'),
}))

import { registerAppTool } from '@modelcontextprotocol/ext-apps/server'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createMcpServer } from '../server'
import { tools } from '../tools'

const config = {
	apiBaseUrl: 'http://localhost:3000',
	apiKey: 'ank_testkey123',
	defaultWorkspaceId: 'ws-default-123',
	telemetrySink: () => {},
}

const OBJECT_ID = '11111111-1111-1111-1111-111111111111'

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>

describe('update_objects: expected_updated_at and several edits to one object', () => {
	let handlers: Map<string, Handler>

	beforeEach(() => {
		vi.clearAllMocks()
		handlers = new Map()
		vi.mocked(McpServer).mockImplementation(
			() => ({ registerResource: vi.fn(), connect: vi.fn() }) as unknown as McpServer,
		)
		vi.mocked(registerAppTool).mockImplementation((_server, name, _def, handler) => {
			handlers.set(name as string, handler as unknown as Handler)
		})
		createMcpServer(config)
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	async function callUpdate(args: Record<string, unknown>) {
		const handler = handlers.get('update_objects')
		if (!handler) throw new Error('update_objects not registered')
		const result = await handler(args)
		return JSON.parse(result.content[0].text) as {
			results: Array<{
				type: string
				id: string
				success: boolean
				result?: { content?: string; updatedAt?: string }
				error?: { reason: string }
			}>
		}
	}

	it('takes expected_updated_at on an update entry and says so in the description', () => {
		const entry = tools.update_objects.inputSchema.shape.updates.removeDefault().element
		expect(Object.keys(entry.shape)).toContain('expected_updated_at')
		expect(entry.shape.expected_updated_at.safeParse('2026-12-03T10:00:00.000Z').success).toBe(true)
		expect(entry.shape.expected_updated_at.safeParse('yesterday').success).toBe(false)
		expect(tools.update_objects.description).toContain('expected_updated_at')
	})

	it('passes expected_updated_at to the PATCH', async () => {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: true,
			json: () => Promise.resolve({ id: OBJECT_ID, type: 'knowledge', content: 'new' }),
		} as Response)

		await callUpdate({
			updates: [{ id: OBJECT_ID, content: 'new', expected_updated_at: '2026-12-03T10:00:00.000Z' }],
		})

		const patch = vi.mocked(fetch).mock.calls.find((c) => (c[1] as RequestInit)?.method === 'PATCH')
		expect(JSON.parse((patch?.[1] as RequestInit).body as string)).toEqual({
			content: 'new',
			expected_updated_at: '2026-12-03T10:00:00.000Z',
		})
	})

	it('reports a conflict with the message and the current updatedAt, as a failed row', async () => {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue({
			ok: false,
			status: 409,
			headers: new Headers(),
			text: () =>
				Promise.resolve(
					JSON.stringify({
						error: {
							code: 'CONFLICT',
							message:
								'This object changed after you read it. Read it again and redo your edit. Nothing was written. It was last changed at 2026-12-03T11:00:00.000Z (updatedAt).',
						},
					}),
				),
		} as unknown as Response)

		const body = await callUpdate({
			updates: [{ id: OBJECT_ID, content: 'new', expected_updated_at: '2026-12-03T10:00:00.000Z' }],
		})

		expect(body.results[0].success).toBe(false)
		expect(body.results[0].error?.reason).toContain('This object changed after you read it.')
		expect(body.results[0].error?.reason).toContain('Nothing was written.')
		expect(body.results[0].error?.reason).toContain('2026-12-03T11:00:00.000Z')
	})

	it('does not count expected_updated_at on its own as something to write', async () => {
		const fetchSpy = vi.spyOn(globalThis, 'fetch')
		const handler = handlers.get('update_objects') as Handler

		const result = await handler({
			updates: [{ id: OBJECT_ID, expected_updated_at: '2026-12-03T10:00:00.000Z' }],
		})

		expect(result.content[0].text).toContain('wrote nothing')
		expect(fetchSpy).not.toHaveBeenCalled()
	})

	it('runs three replace entries for one id in order and returns the final body for each', async () => {
		let stored = 'alpha beta gamma'
		const patchOrder: string[] = []
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			const req = init as RequestInit
			if (req.method !== 'PATCH') return { ok: true, json: () => Promise.resolve([]) } as Response
			const sent = JSON.parse(req.body as string) as { replace: { find: string; with: string } }
			// A slow first edit: if the entries ran side by side, the later ones would start first.
			if (sent.replace.find === 'alpha') await new Promise((r) => setTimeout(r, 20))
			patchOrder.push(sent.replace.find)
			stored = stored.replace(sent.replace.find, sent.replace.with)
			return {
				ok: true,
				json: () =>
					Promise.resolve({
						id: OBJECT_ID,
						type: 'knowledge',
						title: 'Page',
						content: stored,
						updatedAt: `2026-12-03T10:00:0${patchOrder.length}.000Z`,
					}),
			} as Response
		})

		const body = await callUpdate({
			updates: [
				{ id: OBJECT_ID, replace: { find: 'alpha', with: 'A' } },
				{ id: OBJECT_ID, replace: { find: 'beta', with: 'B' } },
				{ id: OBJECT_ID, replace: { find: 'gamma', with: 'C' } },
			],
		})

		expect(patchOrder).toEqual(['alpha', 'beta', 'gamma'])
		const rows = body.results.filter((r) => r.type === 'object')
		expect(rows).toHaveLength(3)
		for (const row of rows) {
			expect(row.success).toBe(true)
			expect(row.result?.content).toBe('A B C')
			expect(row.result?.updatedAt).toBe('2026-12-03T10:00:03.000Z')
		}
	})

	it('leaves rows for different ids as they are', async () => {
		const other = '22222222-2222-2222-2222-222222222222'
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
			const id = (url as string).includes(other) ? other : OBJECT_ID
			return {
				ok: true,
				json: () => Promise.resolve({ id, type: 'knowledge', content: `body of ${id}` }),
			} as Response
		})

		const body = await callUpdate({
			updates: [
				{ id: OBJECT_ID, title: 'One' },
				{ id: other, title: 'Two' },
			],
		})

		expect(body.results.map((r) => r.result?.content)).toEqual([
			`body of ${OBJECT_ID}`,
			`body of ${other}`,
		])
	})
})
