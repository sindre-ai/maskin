import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { type AliasHarness, startAliasHarness } from './helpers/alias-harness'

// See aliases.test.ts: keep the stdio entry point of ../server from listening
// on this process's stdin.
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
	StdioServerTransport: class {
		onmessage?: unknown
		onclose?: unknown
		onerror?: unknown
		async start() {}
		async send() {}
		async close() {}
	},
}))

// Through a real McpServer and client, because the unknown-name check runs inside
// the SDK's argument validation. 12 Nov 2026: list_relationships called with
// entity_id (it takes object_id) ignored the name and listed unrelated rows.

const U1 = '11111111-1111-4111-8111-111111111111'

describe('relationship, graph and file reads reject unknown parameter names', () => {
	let harness: AliasHarness

	beforeAll(async () => {
		harness = await startAliasHarness({
			respond: ({ path }) => (path.startsWith('/api/relationships') ? [] : undefined),
		})
	})
	afterAll(async () => {
		await harness.close()
	})

	it('list_relationships: entity_id fails and names object_id, with no API call', async () => {
		const out = await harness.call('list_relationships', { entity_id: U1 })
		expect(out.isError).toBe(true)
		expect(out.text).toContain('Unrecognised argument name: entity_id (use object_id)')
		expect(out.text).toContain('Accepted names: workspace_id, object_id, source_id')
		expect(out.text).not.toContain('Nothing was written')
		expect(out.requests).toHaveLength(0)
	})

	it('list_relationships: no filter fails instead of listing the workspace', async () => {
		const out = await harness.call('list_relationships', { limit: 10 })
		expect(out.isError).toBe(true)
		expect(out.text).toContain('Pass at least one of: object_id, source_id, target_id, type')
		expect(out.requests).toHaveLength(0)
	})

	it.each([{ object_id: U1 }, { source_id: U1, type: 'in_loop' }, { type: 'attached', limit: 5 }])(
		'list_relationships still accepts %j',
		async (args) => {
			const out = await harness.call('list_relationships', args)
			expect(out.isError).toBe(false)
			expect(out.requests).toHaveLength(1)
		},
	)

	it('traverse_graph, get_objects, list_files and get_file name the accepted spelling', async () => {
		const cases: Array<[string, Record<string, unknown>, string]> = [
			['traverse_graph', { start_id: U1 }, 'start_id (use object_id)'],
			['get_objects', { ids: [U1], include_content: true }, 'include_content (use include:'],
			['list_files', { query: 'video' }, 'query (use q)'],
			['get_file', { file_id: U1 }, 'file_id (use id)'],
		]
		for (const [tool, args, expected] of cases) {
			const out = await harness.call(tool, args)
			expect(out.isError, tool).toBe(true)
			expect(out.text, tool).toContain(`Unrecognised argument name: ${expected}`)
			expect(out.requests, tool).toHaveLength(0)
		}
	})

	it('still accepts the documented parameters on those tools', async () => {
		for (const [tool, args] of [
			['traverse_graph', { object_id: U1, max_depth: 2 }],
			['get_objects', { ids: [U1], include: ['content'] }],
			['list_files', { q: 'video', limit: 5 }],
			['get_file', { id: U1 }],
		] as Array<[string, Record<string, unknown>]>) {
			const out = await harness.call(tool, args)
			expect(out.text, tool).not.toContain('Unrecognised argument')
		}
	})

	it('update_objects keeps saying nothing was written', async () => {
		const out = await harness.call('update_objects', { changes: [] })
		expect(out.isError).toBe(true)
		expect(out.text).toContain('Nothing was written.')
	})
})

// 30 Nov 2026: a repaired trigger could not be attached to its Loop because
// update_loop with trigger_ids succeeded and did nothing, and update_trigger
// with loop_id did the same. Both tools now refuse a name they do not take.
describe('loop and trigger updates reject unknown parameter names', () => {
	let harness: AliasHarness

	beforeAll(async () => {
		harness = await startAliasHarness({
			respond: ({ method, path }) => {
				if (method === 'GET' && path.startsWith('/api/objects/')) {
					return { id: U1, type: 'loop', status: 'live', metadata: { trigger_ids: [] } }
				}
				if (method === 'GET' && path.startsWith('/api/triggers/')) {
					return { id: U1, name: 'a trigger', config: {}, enabled: true }
				}
				if (method === 'PATCH' && path.startsWith('/api/triggers/')) {
					return { id: U1, name: 'a trigger', config: {}, enabled: true }
				}
				return undefined
			},
		})
	})
	afterAll(async () => {
		await harness.close()
	})

	it('update_loop: trigger_ids fails and names add_trigger_ids, with no API call', async () => {
		const out = await harness.call('update_loop', { id: U1, trigger_ids: [U1] })
		expect(out.isError).toBe(true)
		expect(out.text).toContain('Unrecognised argument name: trigger_ids (use add_trigger_ids)')
		expect(out.text).toContain('Accepted names: workspace_id, id, name')
		expect(out.text).toContain('add_trigger_ids')
		expect(out.text).toContain('Nothing was written.')
		expect(out.requests).toHaveLength(0)
	})

	it.each([
		['steps', 'steps (use add_steps or add_trigger_ids)'],
		['triggerIds', 'triggerIds (use add_trigger_ids)'],
		['loop_id', 'loop_id (use id)'],
	])('update_loop: %s fails and names the accepted spelling', async (key, expected) => {
		const out = await harness.call('update_loop', { id: U1, [key]: [] })
		expect(out.isError).toBe(true)
		expect(out.text).toContain(`Unrecognised argument name: ${expected}`)
		expect(out.requests).toHaveLength(0)
	})

	it('update_trigger: loop_id points at update_loop add_trigger_ids', async () => {
		const out = await harness.call('update_trigger', { id: U1, loop_id: U1 })
		expect(out.isError).toBe(true)
		expect(out.text).toContain('loop_id (use add_trigger_ids on update_loop)')
		expect(out.text).toContain('Nothing was written.')
		expect(out.requests).toHaveLength(0)
	})

	it.each([
		['trigger_id', 'trigger_id (use id)'],
		['schedule', 'schedule (use config.expression)'],
		['expression', 'expression (use config.expression)'],
		['status', 'status (use enabled)'],
	])('update_trigger: %s fails and names the accepted spelling', async (key, expected) => {
		const out = await harness.call('update_trigger', { id: U1, [key]: 'x' })
		expect(out.isError).toBe(true)
		expect(out.text).toContain(`Unrecognised argument name: ${expected}`)
		expect(out.requests).toHaveLength(0)
	})

	it('still accepts add_trigger_ids on update_loop and the documented trigger fields', async () => {
		const loop = await harness.call('update_loop', { id: U1, add_trigger_ids: [U1] })
		expect(loop.text).not.toContain('Unrecognised argument')
		expect(loop.requests.length).toBeGreaterThan(0)

		const trigger = await harness.call('update_trigger', { id: U1, name: 'renamed' })
		expect(trigger.text).not.toContain('Unrecognised argument')
		expect(trigger.requests.length).toBeGreaterThan(0)
	})
})
