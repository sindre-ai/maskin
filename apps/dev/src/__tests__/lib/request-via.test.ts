import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { recordEvent, recordEvents } from '../../lib/events/record-event'
import { requestVia, withVia, withViaMetadata } from '../../lib/request-via'

function capturingWriter() {
	const rows: Array<{ action: string; data: unknown }> = []
	const writer = {
		insert: () => ({
			values: async (v: unknown) => {
				for (const row of Array.isArray(v) ? v : [v]) rows.push(row as (typeof rows)[number])
			},
		}),
	} as never
	return { writer, rows }
}

// A route that writes one comment and one chat message's metadata, as the real routes do.
function appWithWrites() {
	const { writer, rows } = capturingWriter()
	const app = new Hono()
	app.use('*', requestVia())
	app.post('/write', async (c) => {
		await recordEvent(writer, {
			workspaceId: 'ws',
			actorId: 'a',
			action: 'commented',
			entityType: 'task',
			entityId: 'e',
			data: { content: 'hi' },
		})
		return c.json({ metadata: withViaMetadata({ mentions: [] }) })
	})
	return { app, rows }
}

describe('requestVia', () => {
	it('saves the tool on a comment and a chat message written through MCP', async () => {
		const { app, rows } = appWithWrites()
		const res = await app.request('/write', {
			method: 'POST',
			headers: { 'X-Client-Source': 'mcp', 'X-Maskin-Via': 'claude_ai' },
		})
		expect(rows[0]?.data).toEqual({ content: 'hi', via: 'claude_ai' })
		expect(await res.json()).toEqual({ metadata: { mentions: [], via: 'claude_ai' } })
	})

	it('marks nothing on a write from the web app, even if it sends the header', async () => {
		const { app, rows } = appWithWrites()
		const res = await app.request('/write', {
			method: 'POST',
			headers: { 'X-Client-Source': 'ui', 'X-Maskin-Via': 'claude_ai' },
		})
		expect(rows[0]?.data).toEqual({ content: 'hi' })
		expect(await res.json()).toEqual({ metadata: { mentions: [] } })
	})

	it('marks nothing when the MCP call names no tool (a Maskin agent session)', async () => {
		const { app, rows } = appWithWrites()
		await app.request('/write', { method: 'POST', headers: { 'X-Client-Source': 'mcp' } })
		expect(rows[0]?.data).toEqual({ content: 'hi' })
	})

	it('drops a tool name that is not on the list', async () => {
		const { app, rows } = appWithWrites()
		await app.request('/write', {
			method: 'POST',
			headers: { 'X-Client-Source': 'mcp', 'X-Maskin-Via': 'Totally Legit Co' },
		})
		expect(rows[0]?.data).toEqual({ content: 'hi' })
	})
})

describe('withVia outside a request', () => {
	it('leaves event data and message metadata untouched', () => {
		expect(withVia('commented', { a: 1 })).toEqual({ a: 1 })
		expect(withViaMetadata({ a: 1 })).toEqual({ a: 1 })
		expect(withViaMetadata(null)).toBeNull()
	})

	it('writes through recordEvents without a mark', async () => {
		const { writer, rows } = capturingWriter()
		await recordEvents(writer, [
			{ workspaceId: 'ws', actorId: 'a', action: 'created', entityType: 'task', entityId: 'e' },
		])
		expect(rows[0]?.data).toBeNull()
	})
})
