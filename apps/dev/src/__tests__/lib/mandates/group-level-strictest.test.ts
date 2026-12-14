import type { GroupLevels } from '@maskin/db/schema'
import { describe, expect, it } from 'vitest'
import { type LevelInputs, effectiveLevel } from '../../../lib/integrations/agent-access'
import { decideAction } from '../../../lib/mandates/decide'
import { decideToolCallByRules, toolRowKind } from '../../../lib/mandates/tool-call'
import type { GroupLevel } from '../../../lib/mandates/types'
import { AGENT, describeAction, row } from './helpers'

/**
 * The group level step of "Put rules in the send gate": the answer for one action is the strictest
 * of the level of the tool's action group and the matching row. The level comes from the real
 * group map (integrations/tool-groups.ts) through effectiveLevel, the same function the tool gate,
 * the gateway and the send routes read, so these tests fail if the two ever drift apart.
 */

function levelInputs(saved: LevelInputs['saved'], groups: GroupLevels = {}): LevelInputs {
	return { provider: 'slack', keychain: false, saved, groups, chatAllowed: false, inPilot: false }
}

const tool = (name: string, inputs: LevelInputs, rows: ReturnType<typeof row>[] = []) =>
	decideToolCallByRules({
		provider: 'slack',
		toolName: name,
		access: effectiveLevel(inputs, name),
		agentId: AGENT,
		rows,
		approvalPath: true,
	})

const askRow = row({ kind: toolRowKind('slack'), tier: 'ask' })
const doAndTellRow = row({ kind: toolRowKind('slack'), tier: 'do_and_tell' })

describe('group level step: a tool call reads the level of its own group', () => {
	it('refuses a group set to Read, whatever the integration level and the rows say', () => {
		const inputs = levelInputs('read_write', { deletes: 'read' })
		for (const rows of [[], [askRow], [doAndTellRow]]) {
			const d = tool('slack_delete_message', inputs, rows)
			expect(d.outcome).toBe('refuse')
			expect(d.cause).toEqual({ source: 'read', level: 'read' })
		}
	})

	it('leaves a sibling group on the integration level when only one group is set', () => {
		const inputs = levelInputs('read_write', { deletes: 'read' })
		expect(tool('slack_add_reaction', inputs).outcome).toBe('allow')
		expect(tool('slack_add_reaction', inputs, [askRow]).outcome).toBe('ask')
	})

	it('lets a group set to Full open a tool above an integration at Read, and a row still tightens it', () => {
		const inputs = levelInputs('read', { deletes: 'read_write' })
		expect(tool('slack_delete_message', inputs).outcome).toBe('allow')
		expect(tool('slack_delete_message', inputs, [askRow]).outcome).toBe('ask')
	})

	it('follows the integration level for a group nobody set, and an Ask row tightens it', () => {
		const inputs = levelInputs('read_write')
		expect(tool('slack_delete_message', inputs).outcome).toBe('allow')
		expect(tool('slack_delete_message', inputs, [askRow]).outcome).toBe('ask')
		expect(tool('slack_delete_message', levelInputs('read')).outcome).toBe('refuse')
	})

	it('keeps today with no rows: the group level alone decides, before and after', () => {
		const cases: [LevelInputs, string][] = [
			[levelInputs('read_write'), 'allow'],
			[levelInputs('read_write', { deletes: 'read' }), 'refuse'],
			[levelInputs('read', { deletes: 'read_write' }), 'allow'],
			[levelInputs('read'), 'refuse'],
		]
		for (const [inputs, expected] of cases) {
			expect(tool('slack_delete_message', inputs, []).outcome).toBe(expected)
		}
	})
})

describe('group level step: the strictest of the level and the row', () => {
	// One action that reaches the gate through a saved draft, no floor, so only level and row speak.
	// Rank: allow < check < ask < refuse. A row can tighten a level and never loosen it, with one
	// exception: on a Draft group a Check then do row is the owner's standing approval.
	const expected: Record<Exclude<GroupLevel, 'unplaced' | null>, Record<string, string>> = {
		read: { none: 'refuse', ask: 'refuse', check_then_do: 'refuse', do_and_tell: 'refuse' },
		draft: { none: 'ask', ask: 'ask', check_then_do: 'check', do_and_tell: 'ask' },
		full: { none: 'allow', ask: 'ask', check_then_do: 'check', do_and_tell: 'allow' },
	}

	for (const level of ['read', 'draft', 'full'] as const) {
		for (const tier of ['none', 'ask', 'check_then_do', 'do_and_tell'] as const) {
			it(`gives ${expected[level][tier]} at level ${level} with ${
				tier === 'none' ? 'no row' : `a ${tier} row`
			}`, () => {
				const rows = tier === 'none' ? [] : [row({ tier })]
				expect(decideAction(describeAction(), rows, level).outcome).toBe(expected[level][tier])
			})
		}
	}

	it('never lets a row make the answer looser than the level, except the standing approval on Draft', () => {
		const rank = { allow: 0, check: 1, ask: 2, refuse: 3 } as const
		for (const level of ['read', 'draft', 'full'] as const) {
			const alone = decideAction(describeAction(), [], level).outcome
			for (const tier of ['ask', 'check_then_do', 'do_and_tell'] as const) {
				const withRow = decideAction(describeAction(), [row({ tier })], level).outcome
				const standingApproval = level === 'draft' && tier === 'check_then_do'
				if (!standingApproval) expect(rank[withRow]).toBeGreaterThanOrEqual(rank[alone])
			}
		}
	})

	it('holds a Draft group with a Check then do row for the check, never lets it go straight', () => {
		const d = decideAction(describeAction(), [row({ tier: 'check_then_do' })], 'draft')
		expect(d.outcome).toBe('check')
		expect(d.cause).toMatchObject({ source: 'row', tier: 'check_then_do' })
	})
})
