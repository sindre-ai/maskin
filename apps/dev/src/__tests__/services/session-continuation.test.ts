import { MAX_CONTINUE_SESSIONS_IN_A_ROW, maxContinuationsInARow } from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import { SESSION_CONTINUE_STARTS_AT, isNextStepWait } from '../../lib/next-steps'
import { continuationCapReached } from '../../services/self-start-limits'
import {
	CARD_HEADLINES,
	type ContinuationFacts,
	type ContinuationStepFacts,
	MAX_CONTINUE_COST_USD_PER_DAY,
	MAX_CONTINUE_SESSIONS_PER_DAY,
	MAX_QUIET_CONTINUE_RUNS,
	buildContinuePrompt,
	cardHeadline,
	cardRationale,
	decideContinuation,
} from '../../services/session-continuation'

const HOUR = 3_600_000
const now = new Date(SESSION_CONTINUE_STARTS_AT.getTime() + 36 * HOUR)
const agent = 'agent-1'

const step = (over: Partial<ContinuationStepFacts> = {}): ContinuationStepFacts => ({
	action: 'Book the invoices',
	status: 'open',
	ownerActorId: agent,
	ownerIsHuman: false,
	ownerName: 'Agent',
	dueAt: new Date(now.getTime() - 5 * 60_000),
	createdAt: new Date(now.getTime() - HOUR),
	waitsFor: null,
	blockedOn: null,
	blockedOnName: null,
	...over,
})

const facts = (over: Partial<ContinuationFacts> = {}): ContinuationFacts => ({
	now,
	session: { actorId: agent, startReason: 'trigger_cron', hasConversation: false },
	paused: false,
	task: { id: 't1', type: 'task', status: 'in_progress', driverId: agent },
	step: step(),
	hasLiveDecisionCard: false,
	hasOpenBlocker: false,
	hasLiveOrNewerSession: false,
	judgedAtEnforce: false,
	streak: 0,
	continueToday: 0,
	costTodayUsd: 0,
	quietRuns: 0,
	...over,
})

describe('decideContinuation', () => {
	it('starts when the step is open, due and owned by the agent', () => {
		expect(decideContinuation(facts())).toEqual({ start: true })
	})

	it('stands down when the judge at enforce already ruled on the ended run', () => {
		expect(decideContinuation(facts({ judgedAtEnforce: true }))).toEqual({
			start: false,
			stop: 'not_applicable',
			detail: null,
			card: null,
		})
	})

	it.each([
		[
			'a person started it',
			{ session: { actorId: agent, startReason: 'person' as const, hasConversation: false } },
		],
		[
			'it is a chat turn',
			{ session: { actorId: agent, startReason: 'trigger_cron' as const, hasConversation: true } },
		],
		[
			'it has no start reason',
			{ session: { actorId: agent, startReason: null, hasConversation: false } },
		],
		['it has no task', { task: null }],
		[
			'the task is driven by someone else',
			{ task: { id: 't1', type: 'task', status: 'in_progress', driverId: 'other' } },
		],
		['another run is live or newer', { hasLiveOrNewerSession: true }],
	])('does not apply when %s', (_name, over) => {
		const d = decideContinuation(facts(over))
		expect(d).toMatchObject({ start: false, stop: 'not_applicable', card: null })
	})

	it('stops with paused when a person paused the agent', () => {
		expect(decideContinuation(facts({ paused: true }))).toMatchObject({ stop: 'paused' })
	})

	it.each(['in_review', 'done', 'blocked', 'backlog'])(
		'stops with done when the task is %s',
		(status) => {
			const d = decideContinuation(
				facts({ task: { id: 't1', type: 'task', status, driverId: agent } }),
			)
			expect(d).toMatchObject({ start: false, stop: 'done', card: null })
		},
	)

	it('starts on an active bet the agent drives', () => {
		const bet = { id: 'b1', type: 'bet', status: 'active', driverId: agent }
		expect(decideContinuation(facts({ task: bet }))).toEqual({ start: true })
	})

	it.each(['opportunity', 'define', 'live', 'paused', 'succeeded', 'failed', 'archived'])(
		'stops with done when the bet is %s',
		(status) => {
			const bet = { id: 'b1', type: 'bet', status, driverId: agent }
			expect(decideContinuation(facts({ task: bet }))).toMatchObject({
				start: false,
				stop: 'done',
				card: null,
			})
		},
	)

	it('stops with done for a type that is never continued', () => {
		const insight = { id: 'i1', type: 'insight', status: 'active', driverId: agent }
		expect(decideContinuation(facts({ task: insight }))).toMatchObject({ stop: 'done' })
	})

	it('stops with done when there is no open step', () => {
		expect(decideContinuation(facts({ step: null }))).toMatchObject({ stop: 'done', card: null })
	})

	it('names the person a step is owned by', () => {
		const d = decideContinuation(
			facts({ step: step({ ownerActorId: 'h1', ownerIsHuman: true, ownerName: 'Sebastian' }) }),
		)
		expect(d).toMatchObject({ stop: 'blocked_on_person', detail: 'Sebastian' })
	})

	it('reads a blocked step by what it waits on', () => {
		expect(
			decideContinuation(
				facts({
					step: step({ status: 'blocked', blockedOn: 'person', blockedOnName: 'Sebastian' }),
				}),
			),
		).toMatchObject({ stop: 'blocked_on_person', detail: 'Sebastian' })
		expect(
			decideContinuation(facts({ step: step({ status: 'blocked', blockedOn: 'object' }) })),
		).toMatchObject({ stop: 'blocked_on_object' })
	})

	it('stops on a live decision card and on an open blocker', () => {
		expect(decideContinuation(facts({ hasLiveDecisionCard: true }))).toMatchObject({
			stop: 'blocked_on_person',
		})
		expect(decideContinuation(facts({ hasOpenBlocker: true }))).toMatchObject({
			stop: 'blocked_on_object',
		})
	})

	it('stops on a step due in 2 days that says what it waits for, and starts on one that does not', () => {
		const due = new Date(now.getTime() + 48 * HOUR)
		expect(
			decideContinuation(facts({ step: step({ dueAt: due, waitsFor: 'Dinero feed updates' }) })),
		).toMatchObject({ stop: 'waiting_with_reason', detail: 'Dinero feed updates' })
		expect(decideContinuation(facts({ step: step({ dueAt: due }) }))).toEqual({ start: true })
	})

	it('starts for a step due within the wait window even when it names a reason', () => {
		const soon = new Date(now.getTime() + 2 * HOUR)
		expect(
			decideContinuation(facts({ step: step({ dueAt: soon, waitsFor: 'the feed' }) })),
		).toEqual({ start: true })
	})

	describe('caps', () => {
		it('allows 5 in a row and stops the 6th', () => {
			expect(decideContinuation(facts({ streak: MAX_CONTINUE_SESSIONS_IN_A_ROW - 1 }))).toEqual({
				start: true,
			})
			expect(decideContinuation(facts({ streak: MAX_CONTINUE_SESSIONS_IN_A_ROW }))).toMatchObject({
				stop: 'cap_in_a_row',
				card: 'cap_in_a_row',
			})
		})

		it('allows 8 a day and stops the 9th', () => {
			expect(
				decideContinuation(facts({ continueToday: MAX_CONTINUE_SESSIONS_PER_DAY - 1 })),
			).toEqual({ start: true })
			expect(
				decideContinuation(facts({ continueToday: MAX_CONTINUE_SESSIONS_PER_DAY })),
			).toMatchObject({ stop: 'cap_per_day', card: 'cap_per_day' })
		})

		it('stops once the day cost reaches 12 dollars', () => {
			expect(
				decideContinuation(facts({ costTodayUsd: MAX_CONTINUE_COST_USD_PER_DAY - 0.01 })),
			).toEqual({ start: true })
			expect(
				decideContinuation(facts({ costTodayUsd: MAX_CONTINUE_COST_USD_PER_DAY })),
			).toMatchObject({ stop: 'cap_cost', card: 'cap_cost' })
		})

		it('stops after 2 quiet runs in a row', () => {
			expect(decideContinuation(facts({ quietRuns: MAX_QUIET_CONTINUE_RUNS - 1 }))).toEqual({
				start: true,
			})
			expect(decideContinuation(facts({ quietRuns: MAX_QUIET_CONTINUE_RUNS }))).toMatchObject({
				stop: 'nothing_changed',
				card: 'nothing_changed',
			})
		})

		it('gives waits, blockers and finished tasks no card even over a cap', () => {
			const over = { streak: 9, continueToday: 20, costTodayUsd: 99, quietRuns: 9 }
			expect(decideContinuation(facts({ ...over, hasOpenBlocker: true }))).toMatchObject({
				card: null,
			})
			expect(
				decideContinuation(
					facts({ ...over, task: { id: 't1', type: 'task', status: 'done', driverId: agent } }),
				),
			).toMatchObject({ card: null })
		})
	})
})

describe('isNextStepWait', () => {
	const base = {
		status: 'open',
		dueAt: new Date(now.getTime() - 60_000),
		createdAt: new Date(now.getTime() - HOUR),
		waitsFor: null,
	}

	it('is false for an open step that is due', () => {
		expect(isNextStepWait(base, now)).toBe(false)
	})

	it('is true for a blocked step', () => {
		expect(isNextStepWait({ ...base, status: 'blocked' }, now)).toBe(true)
	})

	it('is true only for a far step that says what it waits for', () => {
		const far = new Date(now.getTime() + 5 * HOUR)
		expect(isNextStepWait({ ...base, dueAt: far, waitsFor: 'the feed' }, now)).toBe(true)
		expect(isNextStepWait({ ...base, dueAt: far }, now)).toBe(false)
	})

	it('is true for a step made before the rule went live', () => {
		const old = new Date(SESSION_CONTINUE_STARTS_AT.getTime() - HOUR)
		expect(isNextStepWait({ ...base, createdAt: old }, now)).toBe(true)
	})
})

describe('limits and wording', () => {
	it('gives continue its own line of 5 and leaves 2 for the others', () => {
		expect(maxContinuationsInARow('continue')).toBe(5)
		expect(maxContinuationsInARow('task_restart')).toBe(2)
		expect(continuationCapReached(4, 'continue')).toBe(false)
		expect(continuationCapReached(5, 'continue')).toBe(true)
		expect(continuationCapReached(2, 'sweep')).toBe(true)
	})

	it('keeps every card headline a question of 9 words or fewer', () => {
		for (const headline of Object.values(CARD_HEADLINES)) {
			expect(headline.endsWith('?')).toBe(true)
			expect(headline.split(/\s+/).length).toBeLessThanOrEqual(9)
		}
	})

	it('says in each card what happens with no answer', () => {
		for (const kind of Object.keys(CARD_HEADLINES) as (keyof typeof CARD_HEADLINES)[]) {
			expect(cardRationale(kind, 'Books')).toContain('nothing more starts until tomorrow')
		}
	})

	it('names a bet as a bet in the card and the run prompt', () => {
		for (const kind of Object.keys(CARD_HEADLINES) as (keyof typeof CARD_HEADLINES)[]) {
			const headline = cardHeadline(kind, 'bet')
			expect(headline).not.toContain('task')
			expect(headline.endsWith('?')).toBe(true)
			expect(headline.split(/\s+/).length).toBeLessThanOrEqual(9)
			expect(cardRationale(kind, 'Sales restart', 'bet')).not.toContain('task')
			expect(cardHeadline(kind)).toBe(CARD_HEADLINES[kind])
		}
		const prompt = buildContinuePrompt(
			{ id: 'b1', type: 'bet', title: 'Sales restart', status: 'active' },
			{ action: 'Check the pools', status: 'open', dueAt: now },
		)
		expect(prompt.split('\n')[0]).toBe(
			'Your last session ended with work left on this bet. No person asked for this run.',
		)
		expect(prompt).toContain('(bet, active)')
	})

	it('opens the run prompt with why it started and carries the stored step', () => {
		const prompt = buildContinuePrompt(
			{ id: 't1', title: 'Books', status: 'in_progress' },
			{ action: 'Book the invoices', status: 'open', dueAt: now },
		)
		expect(prompt.split('\n')[0]).toBe(
			'Your last session ended with work left on this task. No person asked for this run.',
		)
		expect(prompt).toContain('Book the invoices')
		expect(prompt).not.toContain('Why you were woken')
	})
})
