import { readFileSync } from 'node:fs'
import type { GateOutcome } from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import { decideAction } from '../../../lib/mandates/decide'
import {
	type GrantRung,
	type GrantSeed,
	type LegacyCapability,
	type LegacyLevel,
	type LegacyLevelCell,
	planGrantSeeds,
	renderMigrationList,
	rungForLevel,
	rungForLevelAndRow,
} from '../../../lib/mandates/grant-migration'
import { describeAction, row } from './helpers'

interface OldGateCase {
	level: Exclude<LegacyLevel, 'none'>
	tier: 'ask' | 'check_then_do' | 'do_and_tell' | null
	maxAmount: number | null
	maxPerDay: number | null
	viaDraft: boolean
	amount: number | null
	volumeToday: number
	before: GateOutcome
}

const fixture = JSON.parse(
	readFileSync(new URL('../../fixtures/old-gate-answers.json', import.meta.url), 'utf8'),
) as { count: number; cases: OldGateCase[] }

const send: LegacyCapability = {
	integrationId: 'int-gmail',
	provider: 'gmail',
	groupKey: 'send',
	kinds: ['email'],
	draftPath: true,
}
const tools: LegacyCapability = {
	integrationId: 'int-github',
	provider: 'github',
	groupKey: 'admin',
	kinds: ['tool:github'],
	draftPath: false,
}

const cell = (
	level: LegacyLevel,
	capability = send,
	agentId: string | null = 'agent-1',
): LegacyLevelCell => ({ agentId, capability, level, sourceIds: [`agent_grants:${agentId}`] })

/**
 * What a seed must answer, written from the rung's meaning: the reference the real engine has to
 * match. It reads the seed's caps before the draft rule, as decideAction reads limits first. A
 * Check then do or Do and tell rung releases only a saved draft, so a direct call is refused.
 */
function answer(seed: GrantSeed, call: Pick<OldGateCase, 'viaDraft' | 'amount' | 'volumeToday'>) {
	const rung: GrantRung = seed.rung
	if (rung === 'off' || rung === 'read') return 'refuse'
	const over =
		(seed.maxAmount != null && call.amount != null && call.amount > seed.maxAmount) ||
		(seed.maxPerDay != null && call.volumeToday >= seed.maxPerDay)
	if (over) return 'ask'
	if (rung === 'ask') return 'ask'
	if (rung === 'do') return 'allow'
	if (!call.viaDraft) return 'refuse'
	return rung === 'check_then_do' ? 'check' : 'allow'
}

const RANK: Record<string, number> = { allow: 0, check: 1, ask: 2, refuse: 3 }

describe('rungForLevel', () => {
	it('maps the old levels by the spec: Read to Read, Draft to Ask, Full to Do', () => {
		expect(rungForLevel('none')).toBe('off')
		expect(rungForLevel('read')).toBe('read')
		expect(rungForLevel('draft')).toBe('ask')
		expect(rungForLevel('read_write')).toBe('do')
	})
})

describe('the replay against the frozen answers of the old gate', () => {
	it('has the whole matrix', () => {
		expect(fixture.cases.length).toBe(fixture.count)
		expect(fixture.count).toBeGreaterThan(100)
	})

	it('is still what the old gate answers, so the frozen side has not drifted', () => {
		const level = { read: 'read', draft: 'draft', read_write: 'full' } as const
		for (const c of fixture.cases) {
			const rows = c.tier
				? [row({ tier: c.tier, maxAmount: c.maxAmount, maxPerDay: c.maxPerDay })]
				: []
			const now = decideAction(
				describeAction({
					audience: 'existing_thread',
					initiator: 'person',
					viaDraft: c.viaDraft,
					amount: c.amount,
					volumeToday: c.volumeToday,
				}),
				rows,
				level[c.level],
			)
			expect(now.outcome).toBe(c.before)
		}
	})

	it('gives the same outcome for every level, row, limit and call', () => {
		const wrong: string[] = []
		for (const c of fixture.cases) {
			const rows = c.tier
				? [row({ tier: c.tier, kind: 'email', maxAmount: c.maxAmount, maxPerDay: c.maxPerDay })]
				: []
			const plan = planGrantSeeds({ cells: [cell(c.level)], rows })
			// The grant the call falls under: the row's seed when there is one, else the level's.
			const seed = plan.seeds[plan.seeds.length - 1] as GrantSeed
			const after = answer(seed, c)
			if (after !== c.before) wrong.push(`${JSON.stringify(c)} -> ${after}`)
		}
		expect(wrong).toEqual([])
	})

	it('never lets an agent do more than before, for any case', () => {
		for (const c of fixture.cases) {
			const rows = c.tier
				? [row({ tier: c.tier, kind: 'email', maxAmount: c.maxAmount, maxPerDay: c.maxPerDay })]
				: []
			const plan = planGrantSeeds({ cells: [cell(c.level)], rows })
			const seed = plan.seeds[plan.seeds.length - 1] as GrantSeed
			expect(RANK[answer(seed, c)] ?? -1).toBeGreaterThanOrEqual(RANK[c.before] ?? 99)
		}
	})

	it('answers a direct tool call on a group with no draft path the way the old gate did', () => {
		// A tool call is never via a draft. The old gate refused a Check then do or Do and tell row there.
		for (const c of fixture.cases.filter((x) => !x.viaDraft)) {
			const rows = c.tier
				? [
						row({
							tier: c.tier,
							kind: 'tool:github',
							maxAmount: c.maxAmount,
							maxPerDay: c.maxPerDay,
						}),
					]
				: []
			const plan = planGrantSeeds({ cells: [cell(c.level, tools)], rows })
			const seed = plan.seeds[plan.seeds.length - 1] as GrantSeed
			// One known step tighter, and it is flagged: an Off seed cannot say "ask above the cap", so a
			// call over the cap that used to ask is now refused. Never the other way round.
			if (seed.flags.includes('row_refused_direct_calls_is_off') && c.before === 'ask') {
				expect(answer(seed, c)).toBe('refuse')
			} else {
				expect(answer(seed, c)).toBe(c.before)
			}
		}
	})
})

describe('rungForLevelAndRow', () => {
	it('keeps Read, whatever a row says', () => {
		for (const tier of ['ask', 'check_then_do', 'do_and_tell'] as const) {
			expect(rungForLevelAndRow('read', tier, send).rung).toBe('read')
		}
	})

	it('turns a Check then do row on a Draft group into Check then do, and no other row lifts Draft', () => {
		expect(rungForLevelAndRow('draft', 'check_then_do', send).rung).toBe('check_then_do')
		expect(rungForLevelAndRow('draft', 'do_and_tell', send).rung).toBe('ask')
		expect(rungForLevelAndRow('draft', 'ask', send).rung).toBe('ask')
		expect(rungForLevelAndRow('draft', null, send).rung).toBe('ask')
	})

	it('a row only tightens Full, except that it never goes past Do', () => {
		expect(rungForLevelAndRow('read_write', null, send).rung).toBe('do')
		expect(rungForLevelAndRow('read_write', 'ask', send).rung).toBe('ask')
		expect(rungForLevelAndRow('read_write', 'check_then_do', send).rung).toBe('check_then_do')
		expect(rungForLevelAndRow('read_write', 'do_and_tell', send).rung).toBe('do_and_tell')
	})

	it('keeps Draft as Ask on a group with no draft path, a delete included', () => {
		expect(rungForLevelAndRow('draft', null, tools)).toEqual({ rung: 'ask', flags: [] })
		expect(rungForLevelAndRow('draft', 'do_and_tell', tools)).toEqual({ rung: 'ask', flags: [] })
		expect(rungForLevelAndRow('draft', 'ask', tools)).toEqual({ rung: 'ask', flags: [] })
	})

	it('writes Off and flags it where the old gate refused', () => {
		expect(rungForLevelAndRow('draft', 'check_then_do', tools)).toEqual({
			rung: 'off',
			flags: ['row_refused_direct_calls_is_off'],
		})
		// A direct call under Check then do or Do and tell lands on Off, never Ask (CTO, 24 Dec).
		expect(rungForLevelAndRow('read_write', 'do_and_tell', tools)).toEqual({
			rung: 'off',
			flags: ['row_refused_direct_calls_is_off'],
		})
		expect(rungForLevelAndRow('read_write', 'ask', tools).rung).toBe('ask')
	})

	it('keeps none as Off', () => {
		expect(rungForLevelAndRow('none', 'do_and_tell', send).rung).toBe('off')
	})
})

describe('planGrantSeeds', () => {
	it('gives every level cell its own seed, the default included', () => {
		const plan = planGrantSeeds({
			cells: [cell('read_write'), cell('read', send, 'agent-2'), cell('draft', send, null)],
			rows: [],
		})
		expect(plan.seeds.map((s) => [s.agentId, s.rung])).toEqual([
			['agent-1', 'do'],
			['agent-2', 'read'],
			[null, 'ask'],
		])
	})

	it('applies a workspace row to every agent and a named row to that agent only', () => {
		const plan = planGrantSeeds({
			cells: [cell('read_write', send, 'agent-1'), cell('read_write', send, 'agent-2')],
			rows: [
				row({ id: 'r-all', agentId: null, tier: 'check_then_do' }),
				row({ id: 'r-one', agentId: 'agent-2', tier: 'ask' }),
			],
		})
		const of = (agent: string) =>
			plan.seeds.filter((s) => s.agentId === agent).map((s) => [s.rung, s.origin.rowIds])
		expect(of('agent-1')).toEqual([
			['do', []],
			['check_then_do', ['r-all']],
		])
		// For agent-2 the named row is the more specific and wins; the workspace row is shadowed there.
		expect(of('agent-2')).toEqual([
			['do', []],
			['ask', ['r-one']],
		])
		expect(plan.rows).toEqual([
			{ row: 'r-all', result: 'seeded', seeds: 1 },
			{ row: 'r-one', result: 'seeded', seeds: 1 },
		])
	})

	it('keeps audience, initiator and caps on the seed', () => {
		const plan = planGrantSeeds({
			cells: [cell('read_write')],
			rows: [
				row({
					id: 'r',
					tier: 'ask',
					audience: 'first_contact',
					initiator: 'routine',
					maxAmount: 250,
					maxPerDay: 5,
				}),
			],
		})
		const seed = plan.seeds[1] as GrantSeed
		expect(seed.scope).toEqual({ audience: 'first_contact', initiator: 'routine' })
		expect([seed.maxAmount, seed.maxPerDay]).toEqual([250, 5])
	})

	it('names the kind on a seed when the capability holds more than one', () => {
		const messages: LegacyCapability = {
			...send,
			groupKey: 'messages',
			kinds: ['linkedin_message', 'linkedin_inmail'],
		}
		const plan = planGrantSeeds({
			cells: [cell('read_write', messages)],
			rows: [row({ kind: 'linkedin_inmail', tier: 'ask' })],
		})
		expect(plan.seeds[1]?.scope).toEqual({ kind: 'linkedin_inmail' })
	})

	it('lists a row that has no effect and says why, and never drops one', () => {
		const plan = planGrantSeeds({
			cells: [cell('read'), cell('none', send, 'agent-2')],
			rows: [
				row({ id: 'r-read', agentId: 'agent-1', tier: 'do_and_tell' }),
				row({ id: 'r-off', agentId: 'agent-2', tier: 'ask' }),
				row({ id: 'r-lost', agentId: 'agent-9', tier: 'ask' }),
				row({ id: 'r-odd', kind: 'manual_message', tier: 'ask' }),
			],
		})
		expect(plan.rows).toEqual([
			{ row: 'r-read', result: 'no_effect', because: 'level_read' },
			{ row: 'r-off', result: 'no_effect', because: 'level_off' },
			{ row: 'r-lost', result: 'no_effect', because: 'no_agent_has_it' },
			{ row: 'r-odd', result: 'unplaced_kind' },
		])
		// Read and Off stay as they are: no seed is above its level.
		expect(plan.seeds.map((s) => s.rung)).toEqual(['read', 'off'])
	})

	it('shadows a workspace row by a stricter one of the same kind', () => {
		const plan = planGrantSeeds({
			cells: [cell('read_write')],
			rows: [row({ id: 'a', tier: 'do_and_tell' }), row({ id: 'b', tier: 'ask' })],
		})
		expect(plan.seeds.map((s) => s.rung)).toEqual(['do', 'ask'])
		expect(plan.rows).toEqual([
			{ row: 'a', result: 'no_effect', because: 'shadowed_by_other_row' },
			{ row: 'b', result: 'seeded', seeds: 1 },
		])
	})

	it('never writes a seed above its level, for any level and row', () => {
		const order: GrantRung[] = ['off', 'read', 'ask', 'check_then_do', 'do_and_tell', 'do']
		const ceiling: Record<LegacyLevel, GrantRung> = {
			none: 'off',
			read: 'read',
			draft: 'check_then_do',
			read_write: 'do',
		}
		for (const level of ['none', 'read', 'draft', 'read_write'] as const) {
			for (const tier of ['ask', 'check_then_do', 'do_and_tell'] as const) {
				for (const capability of [send, tools]) {
					const plan = planGrantSeeds({
						cells: [cell(level, capability)],
						rows: [row({ tier, kind: capability.kinds[0] })],
					})
					for (const s of plan.seeds) {
						expect(order.indexOf(s.rung)).toBeLessThanOrEqual(order.indexOf(ceiling[level]))
					}
				}
			}
		}
	})
})

describe('renderMigrationList', () => {
	it('lists every seed with its source and every row that became nothing', () => {
		const plan = planGrantSeeds({
			cells: [cell('read_write', tools), cell('read', send, 'agent-2')],
			rows: [
				row({ id: 'r1', kind: 'tool:github', tier: 'do_and_tell' }),
				row({ id: 'r2', agentId: 'agent-2', tier: 'ask' }),
				row({ id: 'r3', kind: 'manual_message', tier: 'ask' }),
			],
		})
		const text = renderMigrationList(plan, {
			agents: { 'agent-1': 'Developer', 'agent-2': 'Reviewer' },
			integrations: { 'int-github': 'GitHub', 'int-gmail': 'Gmail' },
		})
		expect(text).toContain('Developer, GitHub / admin: Do [from agent_grants:agent-1]')
		expect(text).toContain(
			'FLAG row_refused_direct_calls_is_off [from agent_grants:agent-1, mandates:r1]',
		)
		expect(text).toContain('mandates:r2: no effect, level read')
		expect(text).toContain('mandates:r3: kind not placed in any group, needs a decision')
	})
})
