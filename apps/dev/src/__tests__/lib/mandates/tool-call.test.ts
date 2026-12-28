import { describe, expect, it } from 'vitest'
import {
	TOOL_GROUP_LEVELS,
	type ToolGroupLevels,
	argsForCard,
	decideToolCallByRules,
	describeToolCall,
	levelOfTool,
	toolRowKind,
} from '../../../lib/mandates/tool-call'
import { AGENT, row } from './helpers'

const base = {
	provider: 'acme',
	agentId: AGENT,
	rows: [],
	approvalPath: true,
} as const

describe('levelOfTool', () => {
	it('keeps today: Read and write is Full, Read is Read, None is no level', () => {
		expect(levelOfTool('acme', 'create_issue', 'read_write')).toBe('full')
		expect(levelOfTool('acme', 'create_issue', 'read')).toBe('read')
		expect(levelOfTool('acme', 'create_issue', 'none')).toBeNull()
	})

	it('keeps Draft as Draft, so a tool that needs more than Draft asks and never falls through to Full', () => {
		expect(levelOfTool('acme', 'create_issue', 'draft')).toBe('draft')
		expect(
			decideToolCallByRules({ ...base, toolName: 'create_issue', access: 'draft' }).outcome,
		).toBe('ask')
	})

	it('does not ask a Draft agent again for a tool that needs only Draft, and rows still tighten it', () => {
		const draftTool = {
			...base,
			provider: 'gmail',
			toolName: 'create_draft',
			access: 'draft',
		} as const
		expect(decideToolCallByRules(draftTool).outcome).toBe('allow')
		expect(
			decideToolCallByRules({
				...draftTool,
				rows: [row({ kind: toolRowKind('gmail'), tier: 'ask' })],
			}).outcome,
		).toBe('ask')
	})

	it('does not ask a Draft agent for a tool a custom server placed at Draft, and still asks for the rest', () => {
		const placed = { ...base, toolName: 'create_voucher_draft', access: 'draft' } as const
		expect(decideToolCallByRules(placed).outcome).toBe('ask')
		expect(decideToolCallByRules({ ...placed, toolLevel: 'draft' }).outcome).toBe('allow')
		expect(decideToolCallByRules({ ...placed, toolLevel: 'full' }).outcome).toBe('ask')
		expect(
			decideToolCallByRules({
				...placed,
				toolLevel: 'draft',
				rows: [row({ kind: toolRowKind('acme'), tier: 'ask' })],
			}).outcome,
		).toBe('ask')
	})

	it('ships with no group map, so no provider has an unplaced tool yet', () => {
		expect(TOOL_GROUP_LEVELS).toEqual({})
	})

	it('puts a write tool of a provider with a group map, and in no group, at unplaced', () => {
		const groups: ToolGroupLevels = { acme: { create_issue: 'full', send_note: 'draft' } }
		expect(levelOfTool('acme', 'create_issue', 'read_write', groups)).toBe('full')
		expect(levelOfTool('acme', 'send_note', 'read_write', groups)).toBe('draft')
		expect(levelOfTool('acme', 'frobnicate', 'read_write', groups)).toBe('unplaced')
		// A provider with no map is not affected by another provider's map.
		expect(levelOfTool('other', 'frobnicate', 'read_write', groups)).toBe('full')
	})
})

describe('decideToolCallByRules: nothing tightens before groups or rows exist', () => {
	it('allows every write of a Read and write agent when there are no rows and no group map', () => {
		for (const toolName of ['create_issue', 'delete_issue', 'frobnicate', 'send_message']) {
			expect(decideToolCallByRules({ ...base, toolName, access: 'read_write' }).outcome).toBe(
				'allow',
			)
		}
	})

	it('allows a read', () => {
		expect(
			decideToolCallByRules({ ...base, toolName: 'list_issues', access: 'read_write' }).outcome,
		).toBe('allow')
	})

	it('still refuses a write at Read access, whatever a row says', () => {
		const d = decideToolCallByRules({
			...base,
			toolName: 'create_issue',
			access: 'read',
			rows: [row({ kind: toolRowKind('acme'), tier: 'do_and_tell' })],
		})
		expect(d.outcome).toBe('refuse')
	})
})

describe('decideToolCallByRules: a write in no group asks', () => {
	const groups: ToolGroupLevels = { acme: { create_issue: 'full' } }

	it('asks for an unplaced write, and says it is unplaced', () => {
		const d = decideToolCallByRules({
			...base,
			toolName: 'frobnicate',
			access: 'read_write',
			groups,
		})
		expect(d.outcome).toBe('ask')
		expect(d.cause).toEqual({ source: 'unplaced' })
	})

	it('does not ask for an unplaced tool that reads', () => {
		const d = decideToolCallByRules({
			...base,
			toolName: 'list_issues',
			access: 'read_write',
			groups,
		})
		expect(d.outcome).toBe('allow')
	})

	it('reads an unplaced tool by its first word as well, and the stricter reading wins', () => {
		// A server that calls itself read-only but names the tool as a write is still a write.
		const d = decideToolCallByRules({
			...base,
			toolName: 'delete_everything',
			access: 'read_write',
			groups,
			annotations: { readOnlyHint: true },
		})
		expect(d.outcome).toBe('ask')
	})

	it('lets a placed tool keep its level', () => {
		expect(
			decideToolCallByRules({ ...base, toolName: 'create_issue', access: 'read_write', groups })
				.outcome,
		).toBe('allow')
	})
})

describe('decideToolCallByRules: rows and floors', () => {
	it('lets an Ask row on the provider tighten a Full tool', () => {
		const d = decideToolCallByRules({
			...base,
			toolName: 'create_issue',
			access: 'read_write',
			rows: [row({ kind: toolRowKind('acme'), tier: 'ask' })],
		})
		expect(d.outcome).toBe('ask')
		expect(d.cause).toMatchObject({ source: 'row', tier: 'ask' })
	})

	it('ignores a row for another provider', () => {
		const d = decideToolCallByRules({
			...base,
			toolName: 'create_issue',
			access: 'read_write',
			rows: [row({ kind: toolRowKind('other'), tier: 'ask' })],
		})
		expect(d.outcome).toBe('allow')
	})

	it('asks for a finance write on a floor, whatever the level', () => {
		const d = decideToolCallByRules({
			...base,
			provider: 'numina',
			toolName: 'propose_booked_change',
			access: 'read_write',
		})
		expect(d.outcome).toBe('ask')
		expect(d.cause).toMatchObject({ source: 'floor' })
	})
})

describe('argsForCard', () => {
	it('lists each argument as one short line', () => {
		expect(argsForCard({ title: 'Fix login', count: 3 })).toEqual(['title: Fix login', 'count: 3'])
	})

	it('hides a value under a key that looks like a secret', () => {
		const lines = argsForCard({ api_key: 'abc123', Authorization: 'Bearer x', title: 'ok' })
		expect(lines.join('\n')).not.toContain('abc123')
		expect(lines.join('\n')).not.toContain('Bearer x')
		expect(lines).toContain('title: ok')
	})

	it('cuts long values and long lists, and says how many were left out', () => {
		const long = 'x'.repeat(500)
		expect(argsForCard({ body: long })[0]?.length).toBeLessThan(260)
		const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i]))
		const lines = argsForCard(many)
		expect(lines).toHaveLength(13)
		expect(lines.at(-1)).toBe('and 8 more')
	})

	it('has nothing to show for no arguments, and one line for a bare value', () => {
		expect(argsForCard(undefined)).toEqual([])
		expect(argsForCard(null)).toEqual([])
		expect(argsForCard('go')).toEqual(['input: go'])
	})
})

describe('the three limits at the tool door', () => {
	const kind = toolRowKind('acme')
	const call = {
		...base,
		toolName: 'create_invoice_note',
		access: 'read_write',
		args: { amount: 500 },
	} as const

	it("reads the amount, the action type and today's count into the description", () => {
		const { description } = describeToolCall({ ...call, volumeToday: 4 })
		expect(description).toMatchObject({ amount: 500, actionType: 'create', volumeToday: 4 })
	})

	it('asks over the amount limit and names it', () => {
		const rows = [row({ kind, tier: 'do_and_tell', maxAmount: 100 })]
		expect(decideToolCallByRules({ ...call, rows })).toMatchObject({
			outcome: 'ask',
			cause: { source: 'row', limit: 'amount' },
		})
		expect(decideToolCallByRules({ ...call, args: { amount: 50 }, rows }).cause).not.toHaveProperty(
			'limit',
		)
	})

	it('asks at the count limit and names it', () => {
		const rows = [row({ kind, tier: 'do_and_tell', maxPerDay: 2 })]
		expect(decideToolCallByRules({ ...call, rows, volumeToday: 2 })).toMatchObject({
			outcome: 'ask',
			cause: { source: 'row', limit: 'volume' },
		})
		expect(decideToolCallByRules({ ...call, rows, volumeToday: 1 }).cause).not.toHaveProperty(
			'limit',
		)
	})

	it('asks for an action type the rule does not cover and names it', () => {
		const rows = [row({ kind, tier: 'do_and_tell', actionTypes: ['update'] })]
		expect(decideToolCallByRules({ ...call, rows })).toMatchObject({
			outcome: 'ask',
			cause: { source: 'row', limit: 'action_type' },
		})
		expect(
			decideToolCallByRules({ ...call, toolName: 'update_issue', rows }).cause,
		).not.toHaveProperty('limit')
	})

	it('leaves a call with no limits exactly as before', () => {
		const rows = [row({ kind, tier: 'do_and_tell' })]
		expect(decideToolCallByRules({ ...call, rows, volumeToday: 99 }).cause).not.toHaveProperty(
			'limit',
		)
	})
})
