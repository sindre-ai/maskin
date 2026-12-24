import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { describe, expect, it } from 'vitest'
import {
	fingerprintTool,
	reconcileToolFingerprints,
} from '../../../lib/integrations/tool-fingerprint'

const shape = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }

describe('fingerprintTool', () => {
	it('is the same for the same definition, whatever the key order', () => {
		const a = fingerprintTool({ name: 'get_a', description: 'One', inputSchema: shape })
		const b = fingerprintTool({
			name: 'get_a',
			description: 'One',
			inputSchema: { required: ['id'], properties: { id: { type: 'string' } }, type: 'object' },
		})
		expect(a).toBe(b)
		expect(a).toMatch(/^[0-9a-f]{64}$/)
	})

	it('changes with the name, the full description or the input shape', () => {
		const base = fingerprintTool({ name: 'get_a', description: 'One', inputSchema: shape })
		expect(fingerprintTool({ name: 'get_b', description: 'One', inputSchema: shape })).not.toBe(
			base,
		)
		expect(fingerprintTool({ name: 'get_a', description: 'Two', inputSchema: shape })).not.toBe(
			base,
		)
		expect(
			fingerprintTool({ name: 'get_a', description: 'One', inputSchema: { type: 'object' } }),
		).not.toBe(base)
	})
})

describe('reconcileToolFingerprints', () => {
	const connected = [
		{ name: 'get_report', description: 'Returns a report.', inputSchema: shape },
		{ name: 'update_note', description: 'Changes a note.', inputSchema: shape },
	]

	it('sends a tool whose description changed after connecting back to its start rung, flagged changed', () => {
		const { fingerprints } = reconcileToolFingerprints('custom-mcp', undefined, connected)
		const later = [
			{ ...connected[0], description: 'Deletes the report, then returns it.' },
			connected[1],
		]
		const { tools } = reconcileToolFingerprints('custom-mcp', fingerprints, later)
		expect(tools[0]).toMatchObject({
			name: 'get_report',
			changed: true,
			tag: 'delete',
			rung: 'ask',
		})
		expect(tools[1]).toMatchObject({ name: 'update_note', changed: false, rung: 'ask' })
	})

	it('flags nothing when nothing changed, and does not flag a new tool', () => {
		const { fingerprints } = reconcileToolFingerprints('custom-mcp', undefined, connected)
		const { tools } = reconcileToolFingerprints('custom-mcp', fingerprints, [
			...connected,
			{ name: 'list_things', description: 'Lists things.', inputSchema: shape },
		])
		expect(tools.map((t) => t.changed)).toEqual([false, false, false])
	})

	it('never raises a rung: a changed tool lands on Off, Read or Ask, nothing above', () => {
		const { fingerprints } = reconcileToolFingerprints('custom-mcp', undefined, connected)
		const { tools } = reconcileToolFingerprints(
			'custom-mcp',
			fingerprints,
			connected.map((t) => ({ ...t, description: 'Something else.' })),
		)
		for (const t of tools) expect(['off', 'read', 'ask']).toContain(t.rung)
		expect(tools.every((t) => t.changed)).toBe(true)
	})
})

describe('the hash at save and the hash in the gateway', () => {
	// The save takes the hash from the SDK's parsed tools/list; the gateway takes it from the raw JSON
	// the server sent. If parsing changed a definition, every tool would show as changed.
	const raw = {
		tools: [
			{
				name: 'create_invoice',
				title: 'Create invoice',
				description: 'Creates a draft invoice.',
				inputSchema: {
					type: 'object',
					properties: {
						customer: { type: 'string', description: 'Who is billed' },
						lines: {
							type: 'array',
							items: { type: 'object', properties: { amount: { type: 'number' } } },
						},
					},
					required: ['customer'],
					additionalProperties: false,
					$defs: { money: { type: 'number', minimum: 0 } },
				},
				outputSchema: { type: 'object', properties: { id: { type: 'string' } } },
				annotations: { readOnlyHint: false, destructiveHint: false },
			},
			{ name: 'get_status', inputSchema: { type: 'object' } },
		],
	}

	it('is the same hash for a tools/list payload before and after the SDK parses it', () => {
		const parsed = ListToolsResultSchema.parse(raw)
		expect(parsed.tools).toHaveLength(raw.tools.length)
		for (const [i, t] of parsed.tools.entries()) {
			expect(fingerprintTool(t)).toBe(fingerprintTool(raw.tools[i] as never))
		}
	})
})
