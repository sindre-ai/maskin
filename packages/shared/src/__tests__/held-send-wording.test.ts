import { describe, expect, it } from 'vitest'
import { heldSendActions, heldSendStatusLine } from '../mandates'

const releaseAt = new Date('2026-12-24T14:20:00Z')
const settledAt = new Date('2026-12-24T14:21:30Z')

describe('what a held action says about itself', () => {
	it('says Waiting with the time you can still cancel', () => {
		expect(heldSendStatusLine({ status: 'held', releaseAt, settledAt: null })).toBe(
			'Waiting, cancel until 14:20',
		)
	})

	it('says Sent with the time it went, not the release time', () => {
		expect(heldSendStatusLine({ status: 'released', releaseAt, settledAt })).toBe('Sent 14:21')
	})

	it('reads the time in the reader time zone', () => {
		expect(
			heldSendStatusLine({
				status: 'held',
				releaseAt,
				settledAt: null,
				timezone: 'Europe/Copenhagen',
			}),
		).toBe('Waiting, cancel until 15:20')
	})

	it('falls back to UTC for a time zone it does not know', () => {
		expect(
			heldSendStatusLine({ status: 'held', releaseAt, settledAt: null, timezone: 'Nowhere/Land' }),
		).toBe('Waiting, cancel until 14:20')
	})

	it('never claims a send went when it did not', () => {
		expect(heldSendStatusLine({ status: 'cancelled', releaseAt, settledAt })).toBe(
			'Cancelled 14:21',
		)
		expect(heldSendStatusLine({ status: 'asked', releaseAt, settledAt })).toBe(
			'Not sent, back to a person',
		)
		expect(heldSendStatusLine({ status: 'failed', releaseAt, settledAt })).toBe(
			'Not sent, outcome unknown',
		)
		expect(heldSendStatusLine({ status: 'claimed', releaseAt, settledAt: null })).toBe(
			'Sending now',
		)
	})
})

describe('the taps open on a held action', () => {
	it('offers Cancel only while it waits', () => {
		expect(heldSendActions('held')).toEqual({ cancel: true, mark_wrong: false })
	})

	it('offers Mark wrong after release, never Cancel', () => {
		expect(heldSendActions('released')).toEqual({ cancel: false, mark_wrong: true })
	})

	it('offers neither once it was cancelled, sent back, failed or is being sent', () => {
		for (const status of ['cancelled', 'asked', 'failed', 'claimed'] as const) {
			expect(heldSendActions(status)).toEqual({ cancel: false, mark_wrong: false })
		}
	})
})
