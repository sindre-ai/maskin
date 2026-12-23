import {
	EXAMPLE_USE_CASE,
	FLOW_RUNG_CAP,
	type StepUpEvidence,
	buildUseCaseLine,
	capUseCaseForFlow,
	errorBoundPercent,
	parseUseCase,
	readInstalledUseCases,
	stepUpOffer,
} from '@mandat/api'
import { describe, expect, it } from 'vitest'

const valid = () => ({
	key: 'quote-follow-up',
	name: 'Quote follow-up',
	skillName: 'follow-up-playbook',
	grants: [
		{ capability: 'email', rung: 'ask' },
		{ capability: 'email', rung: 'do_and_tell', audience: 'existing_thread', maxPerDay: 5 },
	],
	checklist: ['Read the whole thread first.'],
	doneWhen: [{ line: 'The reply answers the last question.', checkedBy: 'you' }],
})

describe('parseUseCase', () => {
	it('reads a use case with its four parts', () => {
		const parsed = parseUseCase(valid())
		expect(parsed.ok).toBe(true)
		if (parsed.ok) {
			expect(parsed.useCase.grants).toHaveLength(2)
			expect(parsed.useCase.doneWhen[0]?.checkedBy).toBe('you')
		}
	})

	it('ships an example that parses', () => {
		expect(parseUseCase(EXAMPLE_USE_CASE).ok).toBe(true)
	})

	it('refuses a field it does not know, so a floor cannot ride along', () => {
		for (const extra of ['floors', 'floor', 'apiKey', 'liftFloors']) {
			const parsed = parseUseCase({ ...valid(), [extra]: true })
			expect(parsed.ok, extra).toBe(false)
		}
		const inGrant = parseUseCase({
			...valid(),
			grants: [{ capability: 'email', rung: 'do', floor: 'price' }],
		})
		expect(inGrant.ok).toBe(false)
	})

	it('refuses a scoped or capped grant above Do and tell, which an exception cannot be', () => {
		const parsed = parseUseCase({
			...valid(),
			grants: [{ capability: 'email', rung: 'do', maxPerDay: 3 }],
		})
		expect(parsed.ok).toBe(false)
	})

	it('refuses a missing part: no grants, no checklist, no done-when list', () => {
		expect(parseUseCase({ ...valid(), grants: [] }).ok).toBe(false)
		expect(parseUseCase({ ...valid(), checklist: [] }).ok).toBe(false)
		expect(parseUseCase({ ...valid(), doneWhen: [] }).ok).toBe(false)
	})

	it('refuses a done-when line nobody checks', () => {
		const parsed = parseUseCase({
			...valid(),
			doneWhen: [{ line: 'It was good.', checkedBy: 'vibes' }],
		})
		expect(parsed.ok).toBe(false)
	})

	it('refuses the same grant twice and a rung off the ladder', () => {
		const twice = parseUseCase({
			...valid(),
			grants: [
				{ capability: 'email', rung: 'ask' },
				{ capability: 'email', rung: 'read' },
			],
		})
		expect(twice.ok).toBe(false)
		expect(parseUseCase({ ...valid(), grants: [{ capability: 'email', rung: 'sudo' }] }).ok).toBe(
			false,
		)
	})
})

describe('buildUseCaseLine', () => {
	it('is empty when nothing is installed', () => {
		expect(buildUseCaseLine([])).toBe('')
		expect(buildUseCaseLine(readInstalledUseCases(null))).toBe('')
	})

	it('puts the checklist and the done-when lines, with who checks each, at the start', () => {
		const installed = readInstalledUseCases({
			use_cases: {
				a: {
					name: 'Quote follow-up',
					checklist: ['Read the whole thread first.', 'Name the price once.'],
					doneWhen: [
						{ line: 'The price matches the offer.', checkedBy: 'code' },
						{ line: 'The tone is right.', checkedBy: 'you' },
					],
				},
			},
		})
		const line = buildUseCaseLine(installed)
		expect(line).toContain('## Before you act: Quote follow-up')
		expect(line).toContain('1. Read the whole thread first.')
		expect(line).toContain('2. Name the price once.')
		expect(line).toContain('- The price matches the offer. (Code)')
		expect(line).toContain('- The tone is right. (You)')
	})

	it('drops a malformed stored entry instead of throwing', () => {
		expect(readInstalledUseCases({ use_cases: { a: 'nope', b: { name: 1 } } })).toEqual([])
	})
})

const answer = (i: number, over: Partial<StepUpEvidence> = {}): StepUpEvidence => ({
	at: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
	wrong: false,
	seenBy: 'card',
	doneLevel: 'confirmed',
	checkerAgreed: true,
	epoch: 'model-a|send',
	...over,
})
const run = (n: number, over: Partial<StepUpEvidence> = {}) =>
	Array.from({ length: n }, (_, i) => answer(i, over))

describe('stepUpOffer', () => {
	const epoch = 'model-a|send'

	it('does not offer on 19 clean answers and offers on 20, from Ask to Check then do', () => {
		expect(stepUpOffer({ rung: 'ask', evidence: run(19), currentEpoch: epoch })).toBeNull()
		const offer = stepUpOffer({ rung: 'ask', evidence: run(20), currentEpoch: epoch })
		expect(offer).toMatchObject({ to: 'check_then_do', clean: 20, needed: 20, boundPercent: 15 })
		expect(offer?.text).toContain('Under 15 percent wrong, 95 percent sure')
	})

	it('needs 60 for Do and tell and 100 for Do, and offers nothing from Do, Read or Off', () => {
		expect(
			stepUpOffer({ rung: 'check_then_do', evidence: run(59), currentEpoch: epoch }),
		).toBeNull()
		expect(stepUpOffer({ rung: 'check_then_do', evidence: run(60), currentEpoch: epoch })?.to).toBe(
			'do_and_tell',
		)
		expect(stepUpOffer({ rung: 'do_and_tell', evidence: run(99), currentEpoch: epoch })).toBeNull()
		expect(stepUpOffer({ rung: 'do_and_tell', evidence: run(100), currentEpoch: epoch })?.to).toBe(
			'do',
		)
		for (const rung of ['do', 'read', 'off'] as const) {
			expect(stepUpOffer({ rung, evidence: run(500), currentEpoch: epoch })).toBeNull()
		}
	})

	it('counts only answers a person saw: silence is not a yes', () => {
		const evidence = [...run(15), ...run(30, { seenBy: null })]
		expect(stepUpOffer({ rung: 'ask', evidence, currentEpoch: epoch })).toBeNull()
	})

	it('counts only answers where the job is known to be done', () => {
		expect(
			stepUpOffer({
				rung: 'ask',
				evidence: run(30, { doneLevel: 'reported' }),
				currentEpoch: epoch,
			}),
		).toBeNull()
	})

	it('starts again after a wrong answer, even with clean ones before it', () => {
		const before = run(30)
		const wrong = answer(31, { wrong: true })
		const after = Array.from({ length: 10 }, (_, i) => answer(40 + i))
		expect(
			stepUpOffer({ rung: 'ask', evidence: [...before, wrong, ...after], currentEpoch: epoch }),
		).toBeNull()
		const enough = Array.from({ length: 20 }, (_, i) => answer(40 + i))
		expect(
			stepUpOffer({ rung: 'ask', evidence: [...before, wrong, ...enough], currentEpoch: epoch })
				?.clean,
		).toBe(20)
	})

	it('starts again when the model changes or a new tool tag comes onto the grant', () => {
		expect(stepUpOffer({ rung: 'ask', evidence: run(40), currentEpoch: 'model-b|send' })).toBeNull()
		expect(
			stepUpOffer({ rung: 'ask', evidence: run(40), currentEpoch: 'model-a|send,delete' }),
		).toBeNull()
	})

	it('reports how many the checker agreed with, and the rule-of-three bound', () => {
		const evidence = [
			...run(10),
			...run(10, { checkerAgreed: false }).map((e, i) => ({ ...e, at: answer(100 + i).at })),
		]
		const offer = stepUpOffer({ rung: 'ask', evidence, currentEpoch: epoch })
		expect(offer?.checkerAgreed).toBe(10)
		expect([10, 20, 60, 100].map(errorBoundPercent)).toEqual([30, 15, 5, 3])
	})
})

describe('capUseCaseForFlow', () => {
	it('cuts every grant above the cap down to it and counts them', () => {
		const parsed = parseUseCase({
			...valid(),
			grants: [
				{ capability: 'email', rung: 'do' },
				{ capability: 'email', rung: 'do_and_tell', audience: 'existing_thread', maxPerDay: 5 },
				{ capability: 'status_change', rung: 'ask' },
				{ capability: 'calendar', rung: 'read' },
			],
		})
		expect(parsed.ok).toBe(true)
		if (!parsed.ok) return
		const { useCase, capped } = capUseCaseForFlow(parsed.useCase)
		expect(capped).toBe(2)
		expect(useCase.grants.map((g) => g.rung)).toEqual([FLOW_RUNG_CAP, FLOW_RUNG_CAP, 'ask', 'read'])
		// the caps on a grant stay, only the rung comes down
		expect(useCase.grants[1]?.maxPerDay).toBe(5)
	})

	it('leaves a use case that is already at or under the cap as it is', () => {
		const { useCase, capped } = capUseCaseForFlow(EXAMPLE_USE_CASE)
		expect(capped).toBe(0)
		expect(useCase).toEqual(EXAMPLE_USE_CASE)
	})
})
