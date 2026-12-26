import { describe, expect, it } from 'vitest'
import {
	type AlertSender,
	type DigitalPostAlert,
	FailureAlerter,
	RETURN_WINDOW_MS,
	URGENT_AFTER_MS,
	WARN_AFTER_MS,
} from '../../lib/digital-post/alerts'
import type { PollEvent } from '../../lib/digital-post/poller'

const HOUR = 60 * 60 * 1000
const T0 = Date.parse('2026-12-26T08:00:00Z')

function setup() {
	const clock = { now: T0 }
	const sent: DigitalPostAlert[] = []
	let broken: false | 'throw' | 'false' = false
	const sender: AlertSender = {
		async send(a) {
			if (broken === 'throw') throw new Error('db down')
			if (broken === 'false') return false
			sent.push(a)
			return true
		},
	}
	const alerter = new FailureAlerter({ sender, now: () => clock.now })
	return {
		sent,
		advance(ms: number) {
			clock.now += ms
		},
		breakSender(v: false | 'throw' | 'false') {
			broken = v
		},
		/** One poll cycle as the poller reports it: a list, then what happened, then the end. */
		async cycle(
			ids: string[],
			failures: Array<{ id: string; stage?: 'save' | 'parse'; error?: string }> = [],
			done: string[] = [],
			invalid: string[] = [],
		) {
			const events: PollEvent[] = []
			if (invalid.length > 0) events.push({ kind: 'invalid_ids', ids: invalid })
			events.push({ kind: 'list_ok', listed: ids.length, ids })
			for (const f of failures) {
				events.push({
					kind: 'letter_failed',
					id: f.id,
					stage: f.stage ?? 'save',
					error: f.error ?? 'disk full',
				})
			}
			for (const id of done) events.push({ kind: 'letter_done', id, label: '', files: 1 })
			events.push({ kind: 'cycle_end' })
			for (const e of events) await alerter.report(e)
		},
		async failedList(consecutive = 1) {
			await alerter.report({ kind: 'list_failed', error: 'HTTP 500', consecutive })
			await alerter.report({ kind: 'cycle_end' })
		},
	}
}

describe('alert thresholds sit well inside the 7 day window', () => {
	it('warns at 24 hours and goes urgent at 72 hours, leaving days to act', () => {
		expect(WARN_AFTER_MS).toBe(24 * HOUR)
		expect(URGENT_AFTER_MS).toBe(72 * HOUR)
		expect(RETURN_WINDOW_MS - URGENT_AFTER_MS).toBeGreaterThanOrEqual(96 * HOUR)
	})
})

describe('a letter that stays unsaved', () => {
	it('is quiet at first, then warns at 24 hours and goes urgent at 72 hours', async () => {
		const { cycle, sent, advance } = setup()
		await cycle(['L1'], [{ id: 'L1' }])
		advance(23 * HOUR)
		await cycle(['L1'], [{ id: 'L1' }])
		expect(sent).toHaveLength(0)

		advance(2 * HOUR)
		await cycle(['L1'], [{ id: 'L1' }])
		expect(sent).toHaveLength(1)
		expect(sent[0]).toMatchObject({ level: 'warning', causeKey: 'digital_post_stuck:L1:warning' })
		expect(sent[0]?.rationale).toContain('Letter L1 has been waiting for 25 hours')
		expect(sent[0]?.rationale).toContain('while saving it: disk full')
		expect(sent[0]?.rationale).toContain('2027-01-02')

		advance(48 * HOUR)
		await cycle(['L1'], [{ id: 'L1' }])
		expect(sent.map((s) => s.level)).toEqual(['warning', 'urgent'])
		expect(sent[1]?.headline).toContain('sent back to Virk soon')
	})

	it('puts the reason in the first alert, not just a bare "not processed"', async () => {
		const { cycle, sent, advance } = setup()
		await cycle(['L9'])
		advance(25 * HOUR)
		await cycle(['L9'], [{ id: 'L9', stage: 'parse', error: 'Memo has no MessageHeader' }])
		expect(sent).toHaveLength(1)
		expect(sent[0]?.rationale).toContain('Letter L9')
		expect(sent[0]?.rationale).toContain('while reading it: Memo has no MessageHeader')
	})

	it('says so when a letter was never tried, for example a backlog', async () => {
		const { cycle, sent, advance } = setup()
		await cycle(['L3'])
		advance(25 * HOUR)
		await cycle(['L3'])
		expect(sent[0]?.rationale).toContain('has not been processed yet')
	})

	it('sends each alert once per day, and again the next day', async () => {
		const { cycle, sent, advance } = setup()
		await cycle(['L1'])
		advance(30 * HOUR)
		for (let i = 0; i < 5; i++) {
			await cycle(['L1'])
			advance(10 * 60 * 1000)
		}
		expect(sent).toHaveLength(1)
		advance(24 * HOUR)
		await cycle(['L1'])
		expect(sent).toHaveLength(2)
		expect(sent[1]?.level).toBe('warning')
	})

	it('stops once the letter is done or no longer listed', async () => {
		const { cycle, sent, advance } = setup()
		await cycle(['L1', 'L2'])
		advance(20 * HOUR)
		await cycle(['L1', 'L2'])
		advance(10 * HOUR)
		// L2 was received elsewhere; L1 gets done in this cycle. L1 was already 30 hours old.
		await cycle(['L1'], [], ['L1'])
		expect(sent).toHaveLength(0)
		advance(24 * HOUR)
		await cycle([])
		expect(sent).toHaveLength(0)
	})
})

describe('a poller that cannot list', () => {
	it('warns after 24 hours without a successful list and goes urgent after 72', async () => {
		const { failedList, sent, advance } = setup()
		await failedList()
		advance(20 * HOUR)
		await failedList(40)
		expect(sent).toHaveLength(0)
		advance(5 * HOUR)
		await failedList(50)
		expect(sent[0]).toMatchObject({ level: 'warning', causeKey: 'digital_post_down:warning' })
		advance(48 * HOUR)
		await failedList(90)
		expect(sent.at(-1)).toMatchObject({ level: 'urgent', causeKey: 'digital_post_down:urgent' })
	})

	it('a successful list resets the clock', async () => {
		const { failedList, cycle, sent, advance } = setup()
		advance(23 * HOUR)
		await cycle([])
		advance(23 * HOUR)
		await failedList()
		expect(sent).toHaveLength(0)
	})
})

describe('when the alert cannot be sent', () => {
	it('does not throw and tries again next cycle', async () => {
		const { cycle, sent, advance, breakSender } = setup()
		await cycle(['L1'])
		advance(25 * HOUR)
		breakSender('throw')
		await expect(cycle(['L1'])).resolves.toBeUndefined()
		expect(sent).toHaveLength(0)
		breakSender(false)
		await cycle(['L1'])
		expect(sent).toHaveLength(1)
	})

	it('tries again when the sender says nothing was sent, as the real one does on a database error', async () => {
		const { cycle, sent, advance, breakSender } = setup()
		await cycle(['L1'])
		advance(25 * HOUR)
		breakSender('false')
		await cycle(['L1'])
		expect(sent).toHaveLength(0)
		advance(10 * 60 * 1000)
		breakSender(false)
		await cycle(['L1'])
		expect(sent).toHaveLength(1)
		// Once a card is written it is not asked for again the same day.
		advance(10 * 60 * 1000)
		await cycle(['L1'])
		expect(sent).toHaveLength(1)
	})
})

describe('a letter whose id cannot be used', () => {
	it('still warns at 24 hours and goes urgent at 72, because it is waiting and never saved', async () => {
		const { cycle, sent, advance } = setup()
		await cycle([], [], [], ['bad id'])
		advance(23 * HOUR)
		await cycle([], [], [], ['bad id'])
		expect(sent).toHaveLength(0)
		advance(2 * HOUR)
		await cycle([], [], [], ['bad id'])
		expect(sent).toHaveLength(1)
		expect(sent[0]).toMatchObject({
			level: 'warning',
			causeKey: 'digital_post_stuck:bad id:warning',
		})
		expect(sent[0]?.rationale).toContain('id Digital Post gave for it could not be used')
		advance(48 * HOUR)
		await cycle([], [], [], ['bad id'])
		expect(sent.at(-1)?.level).toBe('urgent')
	})

	it('stops when the letter is no longer listed', async () => {
		const { cycle, sent, advance } = setup()
		await cycle(['L1'], [], [], ['bad id'])
		advance(20 * HOUR)
		await cycle(['L1'], [], [], ['bad id'])
		advance(10 * HOUR)
		await cycle(['L1'])
		expect(sent.map((s) => s.causeKey)).toEqual(['digital_post_stuck:L1:warning'])
	})
})
