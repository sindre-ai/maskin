import { describe, expect, it } from 'vitest'
import { applyObjectUpdate } from '../../lib/object-update'
import {
	SuccessEventRefusedError,
	isCountableSuccessEvent,
	successEventRefusal,
} from '../../lib/success-event'
import { buildObject } from '../factories'

describe('isCountableSuccessEvent', () => {
	it.each([
		'signup_completed | threshold: >= 10',
		'signup_completed | threshold: >= 10 | filter: plan = pro',
		'Weekly trial starts | states: confirmed, reverted | threshold: >= 10',
		'Trials | states: confirmed | threshold: = 5',
		'none, internal | guard: live bets with an uncountable success event | threshold: <= 0',
	])('accepts %s', (value) => {
		expect(isCountableSuccessEvent(value)).toBe(true)
	})

	it.each([
		['empty', ''],
		['missing', undefined],
		['prose', 'People sign up more often after the change'],
		['event without threshold', 'signup_completed'],
		['event name not snake_case', 'SignupCompleted | threshold: >= 10'],
		['bad comparison', 'signup_completed | threshold: about 10'],
		['empty filter', 'signup_completed | threshold: >= 10 | filter:'],
		['query without states', 'Weekly trial starts | threshold: >= 10'],
		['query with empty states', 'Weekly trial starts | states:  , | threshold: >= 10'],
		['none without guard', 'none, internal | threshold: <= 0'],
		['none with empty guard', 'none, internal | guard: | threshold: <= 0'],
		['no spaces around the bar', 'signup_completed|threshold: >= 10'],
	])('refuses %s', (_label, value) => {
		expect(isCountableSuccessEvent(value)).toBe(false)
	})
})

describe('successEventRefusal', () => {
	const prose = { success_event: 'more people sign up' }
	const valid = { success_event: 'signup_completed | threshold: >= 10' }

	it('refuses a bet moving into active or live with an uncountable event', () => {
		for (const toStatus of ['active', 'live']) {
			const text = successEventRefusal({
				type: 'bet',
				fromStatus: 'define',
				toStatus,
				metadata: prose,
			})
			expect(text).toContain('signup_completed | threshold: >= 10')
			expect(text).toContain('states:')
			expect(text).toContain('none, internal | guard:')
		}
	})

	it('lets a valid event through, and leaves other types and statuses alone', () => {
		expect(
			successEventRefusal({
				type: 'bet',
				fromStatus: 'define',
				toStatus: 'active',
				metadata: valid,
			}),
		).toBeNull()
		expect(
			successEventRefusal({
				type: 'task',
				fromStatus: 'todo',
				toStatus: 'active',
				metadata: prose,
			}),
		).toBeNull()
		for (const toStatus of ['define', 'succeeded', 'failed', 'paused']) {
			expect(
				successEventRefusal({ type: 'bet', fromStatus: 'live', toStatus, metadata: prose }),
			).toBeNull()
		}
	})

	it('never blocks an edit to a bet already at the status', () => {
		expect(
			successEventRefusal({ type: 'bet', fromStatus: 'live', toStatus: 'live', metadata: prose }),
		).toBeNull()
		expect(
			successEventRefusal({
				type: 'bet',
				fromStatus: 'active',
				toStatus: undefined,
				metadata: prose,
			}),
		).toBeNull()
	})
})

/** A transaction stub whose row lock returns one row; enough to reach the check in the write. */
function txReturning(row: unknown) {
	const chain = {
		from: () => chain,
		where: () => chain,
		for: () => chain,
		limit: async () => [row],
	}
	return { select: () => chain } as never
}

describe('applyObjectUpdate success event check', () => {
	const input = (body: Record<string, unknown>) => ({ id: 'x', actorId: 'a', body: body as never })

	it('refuses a person move of a bet to active, the way a card tap writes it', async () => {
		const bet = buildObject({ type: 'bet', status: 'define', metadata: { success_event: 'prose' } })
		await expect(
			applyObjectUpdate(txReturning(bet), input({ status: 'active' })),
		).rejects.toBeInstanceOf(SuccessEventRefusedError)
	})

	it('reads the field as it will be after the patch, so one call can fix it and move the bet', async () => {
		const bet = buildObject({ type: 'bet', status: 'define', metadata: { success_event: 'prose' } })
		const patched = input({
			status: 'active',
			metadata: { success_event: 'signup_completed | threshold: >= 10' },
		})
		// Past the check the stub has no update; the error is not the refusal.
		await expect(applyObjectUpdate(txReturning(bet), patched)).rejects.not.toBeInstanceOf(
			SuccessEventRefusedError,
		)
	})
})
