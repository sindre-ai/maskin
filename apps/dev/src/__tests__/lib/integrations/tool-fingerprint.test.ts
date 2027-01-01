import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { describe, expect, it } from 'vitest'
import { fingerprintTool, pinHash, pinTool } from '../../../lib/integrations/tool-fingerprint'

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

describe('pinTool', () => {
	const tool = {
		name: 'get_report',
		title: 'Get report',
		description: 'Returns a report.',
		inputSchema: shape,
		outputSchema: { type: 'object', properties: { url: { type: 'string' } } },
		annotations: { readOnlyHint: true },
	}

	it('keeps the text the hash was taken from, so a change can be shown old beside new', () => {
		const pin = pinTool(tool)
		expect(pin.hash).toBe(pinHash(tool))
		expect(pin.description).toBe('Returns a report.')
		expect(pin.input).toContain('"required"')
		expect(pin.output).toContain('"url"')
		expect(pin.annotations).toContain('readOnlyHint')
		expect(pin.title).toBe('Get report')
		expect(pin.truncated).toBe(false)
	})

	it('covers what the first fingerprint did not: output schema, annotations and title', () => {
		const base = pinHash(tool)
		expect(pinHash({ ...tool, outputSchema: { type: 'string' } })).not.toBe(base)
		expect(pinHash({ ...tool, annotations: { readOnlyHint: false } })).not.toBe(base)
		expect(pinHash({ ...tool, title: 'Other' })).not.toBe(base)
		expect(fingerprintTool({ ...tool, outputSchema: { type: 'string' } })).toBe(
			fingerprintTool(tool),
		)
	})

	it('is the same for the same definition, whatever the key order', () => {
		expect(
			pinHash({
				...tool,
				inputSchema: { required: ['id'], properties: shape.properties, type: 'object' },
			}),
		).toBe(pinHash(tool))
	})

	it('says so when the stored copy of a long text was cut, and still hashes the whole text', () => {
		const long = { ...tool, description: 'x'.repeat(25_000) }
		const pin = pinTool(long)
		expect(pin.description).toHaveLength(20_000)
		expect(pin.truncated).toBe(true)
		expect(pin.hash).toBe(pinHash(long))
		expect(pin.hash).not.toBe(pinHash({ ...long, description: 'x'.repeat(20_000) }))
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
