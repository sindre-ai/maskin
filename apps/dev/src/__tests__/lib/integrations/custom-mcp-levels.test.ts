import { describe, expect, it } from 'vitest'
import {
	customMcpServerSchema,
	customMcpServerWriteSchema,
	placedToolLevel,
	summarizeServer,
	toolLevelsFromAllowedList,
} from '../../../lib/integrations/custom-mcp'

const HTTP = { type: 'http' as const, url: 'https://tools.example.com/mcp' }

describe('toolLevelsFromAllowedList', () => {
	it('places a read by the sorter as read and any other listed tool as draft', () => {
		expect(
			toolLevelsFromAllowedList(['list_vouchers', 'get_contact', 'create_voucher_draft']),
		).toEqual({ list_vouchers: 'read', get_contact: 'read', create_voucher_draft: 'draft' })
	})

	it('puts a tool the sorter cannot read at draft, as it needed Read and write before', () => {
		// CamelCase names are not read verbs to the sorter, so a Read agent could not call them
		// under the old list either: Draft keeps exactly that.
		expect(toolLevelsFromAllowedList(['GetContactByName', 'SearchBankTransactions'])).toEqual({
			GetContactByName: 'draft',
			SearchBankTransactions: 'draft',
		})
	})

	it('never places a tool at full, and leaves the unlisted ones unplaced', () => {
		const levels = toolLevelsFromAllowedList(['delete_voucher', 'book_voucher'])
		expect(Object.values(levels)).not.toContain('full')
		expect(Object.keys(levels)).toEqual(['delete_voucher', 'book_voucher'])
	})
})

describe('placedToolLevel', () => {
	it('is null when the server places nothing, so the sorter decides', () => {
		expect(placedToolLevel(undefined, 'list_docs')).toBeNull()
	})

	it('is Full for a tool a placing server did not name', () => {
		expect(placedToolLevel({ list_vouchers: 'read' }, 'list_docs')).toBe('full')
		expect(placedToolLevel({ list_vouchers: 'read' }, 'toString')).toBe('full')
		expect(placedToolLevel({ list_vouchers: 'read' }, 'list_vouchers')).toBe('read')
	})
})

describe('the server definition', () => {
	it('accepts tool levels on a gated server and says so in the summary', () => {
		const server = customMcpServerWriteSchema.parse({
			...HTTP,
			tool_levels: { list_vouchers: 'read', create_voucher_draft: 'draft' },
		})
		expect(summarizeServer(server)).toMatchObject({ gated: true, drafts: true })
		expect(
			summarizeServer(customMcpServerWriteSchema.parse({ ...HTTP, tool_levels: { a: 'read' } })),
		).toMatchObject({ drafts: false })
	})

	it('refuses levels it cannot enforce, an empty set, an unknown level and too many tools', () => {
		const bad = [
			{ type: 'stdio', command: 'npx', tool_levels: { a: 'read' } },
			{ type: 'http', url: 'http://localhost:9000/mcp', tool_levels: { a: 'read' } },
			{ ...HTTP, tool_levels: {} },
			{ ...HTTP, tool_levels: { a: 'admin' } },
			{
				...HTTP,
				tool_levels: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`t${i}`, 'read'])),
			},
		]
		for (const server of bad) {
			expect(customMcpServerWriteSchema.safeParse(server).success, JSON.stringify(server)).toBe(
				false,
			)
		}
	})

	it('no longer accepts the old list on write, but still reads a stored one until it is moved', () => {
		const withList = { ...HTTP, allowed_tools: ['list_vouchers'] }
		expect(customMcpServerWriteSchema.safeParse(withList).success).toBe(false)
		expect(customMcpServerSchema.safeParse(withList).success).toBe(true)
	})
})

describe('tool_fingerprints', () => {
	const fingerprints = { get_a: 'a'.repeat(64) }

	it('is accepted in a stored server, so the save route can keep the baseline', () => {
		const parsed = customMcpServerSchema.parse({ ...HTTP, tool_fingerprints: fingerprints })
		expect(parsed.tool_fingerprints).toEqual(fingerprints)
	})

	it('is refused in a write, so no caller can send their own hashes', () => {
		expect(
			customMcpServerWriteSchema.safeParse({ ...HTTP, tool_fingerprints: fingerprints }).success,
		).toBe(false)
	})

	it('refuses a value that is not a sha256 hash', () => {
		expect(
			customMcpServerSchema.safeParse({ ...HTTP, tool_fingerprints: { get_a: 'nope' } }).success,
		).toBe(false)
	})
})

describe('changed_tools', () => {
	it('is accepted in a stored server, so the gateway can keep the mark', () => {
		const parsed = customMcpServerSchema.parse({ ...HTTP, changed_tools: ['get_a'] })
		expect(parsed.changed_tools).toEqual(['get_a'])
	})

	it('is refused in a write, so no caller can set or clear it', () => {
		expect(
			customMcpServerWriteSchema.safeParse({ ...HTTP, changed_tools: ['get_a'] }).success,
		).toBe(false)
	})
})

describe('what a person decided about a server', () => {
	const pin = {
		hash: 'a'.repeat(64),
		description: 'Returns a report.',
		input: '{}',
		output: '',
		annotations: '',
		title: '',
		truncated: false,
	}
	const trust = {
		tool_pins: { get_a: pin },
		new_tools: ['get_b'],
		flagged_tools: ['get_c'],
		trusted: { by: '00000000-0000-4000-8000-000000000001', at: '2027-01-01T08:00:00.000Z' },
		flagged: true,
	}

	it('is accepted in a stored server', () => {
		const parsed = customMcpServerSchema.parse({ ...HTTP, ...trust })
		expect(parsed.tool_pins?.get_a).toEqual(pin)
		expect(parsed.trusted?.by).toBe(trust.trusted.by)
	})

	it('is refused in a write, field by field, so no caller can trust, pin, flag or unflag', () => {
		for (const [key, value] of Object.entries(trust)) {
			expect(customMcpServerWriteSchema.safeParse({ ...HTTP, [key]: value }).success, key).toBe(
				false,
			)
		}
	})

	it('refuses a pin that is not a hash', () => {
		expect(
			customMcpServerSchema.safeParse({ ...HTTP, tool_pins: { get_a: { ...pin, hash: 'nope' } } })
				.success,
		).toBe(false)
	})
})
