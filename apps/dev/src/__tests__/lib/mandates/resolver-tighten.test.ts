import { applyProtections } from '@mandat/api'
import { describe, expect, it } from 'vitest'
import { tagOfTool, tightenDecision } from '../../../lib/mandates/resolver'
import type { GateDecision } from '../../../lib/mandates/types'
import { wordDecision } from '../../../lib/mandates/wording'

const allow: GateDecision = {
	outcome: 'allow',
	cause: { source: 'level', level: 'full' },
	inputs: { rowId: null, level: 'full', floorId: null, ownWork: false, initiator: 'unknown' },
}
const ON = { outside_content: 'on', stopped: 'on', daily_cap: 'on' } as const

const result = (over: Partial<Parameters<typeof applyProtections>[0]>, modes = ON) =>
	applyProtections(
		{
			tag: 'send',
			rung: 'do',
			stopped: false,
			outsideContent: false,
			starterRung: null,
			countToday: 0,
			items: 1,
			...over,
		},
		modes,
	)

describe('tightenDecision', () => {
	it('leaves a decision alone when nothing is enforced', () => {
		expect(tightenDecision(allow, result({ outsideContent: true }, {} as never))).toBe(allow)
	})

	it('holds a direct send from outside content: Check then do cannot run with no check', () => {
		const d = tightenDecision(allow, result({ outsideContent: true }))
		expect(d.outcome).toBe('ask')
		expect(d.cause).toEqual({ source: 'protection', protection: 'outside_content' })
	})

	it('refuses a delete and a spend from outside content', () => {
		expect(tightenDecision(allow, result({ tag: 'delete', outsideContent: true })).outcome).toBe(
			'refuse',
		)
		expect(tightenDecision(allow, result({ tag: 'spend', outsideContent: true })).outcome).toBe(
			'refuse',
		)
	})

	it('refuses everything while stopped', () => {
		const d = tightenDecision(allow, result({ tag: 'change', stopped: true }))
		expect(d.outcome).toBe('refuse')
		expect(wordDecision(d).text).toContain('stopped')
	})

	it('never loosens: a decision that already asks stays asking', () => {
		const ask: GateDecision = { ...allow, outcome: 'ask' }
		expect(tightenDecision(ask, result({ rung: 'ask', outsideContent: true })).outcome).toBe('ask')
		const refuse: GateDecision = { ...allow, outcome: 'refuse' }
		expect(tightenDecision(refuse, result({ outsideContent: true })).outcome).toBe('refuse')
	})
})

describe('tagOfTool', () => {
	it('reads a read as a read', () => {
		expect(tagOfTool({ provider: 'slack', toolName: 'slack_get_channel_history' })).toBe('read')
	})

	it('tags a send, a delete and a change by the tool', () => {
		expect(tagOfTool({ provider: 'slack', toolName: 'slack_send_message', sends: true })).toBe(
			'send',
		)
		expect(tagOfTool({ provider: 'linear', toolName: 'delete_issue' })).toBe('delete')
		expect(tagOfTool({ provider: 'linear', toolName: 'create_issue' })).toBe('change')
	})

	it('tags a finance floor as spend', () => {
		expect(tagOfTool({ provider: 'dinero', toolName: 'book_voucher', floor: 'booking' })).toBe(
			'spend',
		)
	})

	it('tags a destructive hint as a delete', () => {
		expect(
			tagOfTool({
				provider: 'linear',
				toolName: 'archive_everything',
				annotations: { destructiveHint: true },
			}),
		).toBe('delete')
	})
})
