import type { StepUpEvidence } from '@mandat/api'
import { describe, expect, it } from 'vitest'
import type { PageGrant, PageThing } from '../../../lib/mandates/grants-page'
import { noStepUpEvidence, stepUpsFor } from '../../../lib/mandates/step-up-offers'

const AGENT = '00000000-0000-4000-8000-00000000000a'
const THING = '00000000-0000-4000-8000-0000000000c1'

const thing = (only: PageThing['only']): PageThing => ({
	id: THING,
	capability: 'tool:gmail',
	name: 'Gmail',
	provider: 'gmail',
	only,
	hasGroupLevels: false,
})

const grant = (rung: PageGrant['rung']): PageGrant => ({
	agent: AGENT,
	thing: THING,
	rung,
	store: 'grants',
	narrowedBy: 0,
})

function answers(n: number, over: Partial<StepUpEvidence> = {}): StepUpEvidence[] {
	return Array.from({ length: n }, (_, i) => ({
		at: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
		wrong: false,
		seenBy: 'card' as const,
		doneLevel: 'confirmed' as const,
		checkerAgreed: null,
		epoch: 'e1',
		...over,
	}))
}

const source = (evidence: StepUpEvidence[]) => () => ({ evidence, currentEpoch: 'e1' })

describe('stepUpsFor', () => {
	it('shows no card when there is no evidence at all', () => {
		expect(stepUpsFor([grant('tell')], [thing(['ask', 'do'])], noStepUpEvidence)).toEqual([])
	})

	it('offers Do and tell to Do after 100 clean answers, with the bound', () => {
		const out = stepUpsFor([grant('tell')], [thing(['ask', 'tell', 'do'])], source(answers(100)))
		expect(out).toEqual([
			{ agent: AGENT, thing: THING, to: 'do', clean: 100, checkerAgreed: null, boundPercent: 3 },
		])
	})

	it('offers nothing one answer short of the threshold', () => {
		expect(stepUpsFor([grant('tell')], [thing(['tell', 'do'])], source(answers(99)))).toEqual([])
	})

	it('counts the checker only when a checker ran on something', () => {
		const ev = [
			...answers(60, { checkerAgreed: true }).slice(0, 55),
			...answers(60, { checkerAgreed: false }).slice(55),
		]
		const out = stepUpsFor([grant('check')], [thing(['check', 'tell'])], source(ev))
		expect(out[0]).toMatchObject({ to: 'tell', clean: 60, checkerAgreed: 55, boundPercent: 5 })
	})

	it('does not count unseen answers, or answers whose job is not done', () => {
		const ev = [
			...answers(30, { seenBy: null }),
			...answers(30, { doneLevel: 'reported' }).map((e) => ({ ...e, at: `${e.at}1` })),
		]
		expect(stepUpsFor([grant('ask')], [thing(['ask', 'check'])], source(ev))).toEqual([])
	})

	it('restarts after a wrong answer', () => {
		const ev = answers(25)
		ev[24] = { ...ev[24], wrong: true } as StepUpEvidence
		expect(stepUpsFor([grant('ask')], [thing(['ask', 'check'])], source(ev))).toEqual([])
	})

	it('does not offer a rung the page cannot save on a tool', () => {
		// Ask to Check then do: the tool cannot be held for Check then do, so no card.
		expect(
			stepUpsFor([grant('ask')], [thing(['off', 'read', 'ask', 'do'])], source(answers(20))),
		).toEqual([])
	})

	it('offers nothing from Read, Off or Do', () => {
		for (const rung of ['off', 'read', 'do'] as const) {
			expect(
				stepUpsFor([grant(rung)], [thing(['off', 'read', 'ask', 'do'])], source(answers(200))),
			).toEqual([])
		}
	})
})
