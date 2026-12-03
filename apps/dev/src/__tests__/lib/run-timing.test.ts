import { describe, expect, it } from 'vitest'
import {
	SCHEDULED_FOR_CONFIG_KEY,
	buildRunTimingLine,
	queueWaitMinutes,
	withRunTiming,
} from '../../lib/run-timing'

const at = (iso: string) => new Date(iso)
const TICK = '2026-11-27T10:00:00.000Z'

describe('buildRunTimingLine', () => {
	it('gives no line when the wait is under a minute', () => {
		const line = buildRunTimingLine({
			scheduledFor: at(TICK),
			admittedAt: at('2026-11-27T10:00:01.000Z'),
			startedAt: at('2026-11-27T10:00:01.000Z'),
		})
		expect(line).toBeNull()
		expect(
			buildRunTimingLine({
				scheduledFor: at(TICK),
				admittedAt: at('2026-11-27T10:00:01.000Z'),
				startedAt: at('2026-11-27T10:01:00.500Z'),
			}),
		).toBeNull()
	})

	it('gives the line for a 31 minute wait', () => {
		const line = buildRunTimingLine({
			scheduledFor: at(TICK),
			admittedAt: at('2026-11-27T10:00:01.000Z'),
			startedAt: at('2026-11-27T10:31:30.000Z'),
		})
		expect(line).toBe(
			'Run timing: scheduled 2026-11-27T10:00:00.000Z, admitted 2026-11-27T10:00:01.000Z, started 2026-11-27T10:31:30.000Z, queue wait 31 min. Judge any late-start rule from the admitted time, not from the moment you started.',
		)
	})

	it('gives the line at exactly one minute', () => {
		const line = buildRunTimingLine({
			scheduledFor: at(TICK),
			admittedAt: at('2026-11-27T10:00:00.000Z'),
			startedAt: at('2026-11-27T10:01:00.000Z'),
		})
		expect(line).toContain('queue wait 1 min.')
	})
})

describe('queueWaitMinutes', () => {
	it('never goes negative', () => {
		expect(queueWaitMinutes(at('2026-11-27T10:05:00Z'), at('2026-11-27T10:00:00Z'))).toBe(0)
	})
})

describe('withRunTiming', () => {
	const base = { actionPrompt: 'Run the dialer.', createdAt: at('2026-11-27T10:00:01.000Z') }

	it('leaves the prompt alone when the wait is zero', () => {
		const session = { ...base, config: { [SCHEDULED_FOR_CONFIG_KEY]: TICK } }
		expect(withRunTiming(session, at('2026-11-27T10:00:05.000Z'))).toBe('Run the dialer.')
	})

	it('appends the line after a 31 minute wait', () => {
		const session = { ...base, config: { [SCHEDULED_FOR_CONFIG_KEY]: TICK } }
		const out = withRunTiming(session, at('2026-11-27T10:31:01.000Z'))
		expect(
			out.startsWith('Run the dialer.\n\nRun timing: scheduled 2026-11-27T10:00:00.000Z,'),
		).toBe(true)
		expect(out).toContain('admitted 2026-11-27T10:00:01.000Z')
		expect(out).toContain('queue wait 31 min.')
	})

	it("uses the retry session's own, later admitted time and keeps the original tick", () => {
		// A retry after a usage limit is a new row: its createdAt is when the retry was admitted.
		const retry = {
			actionPrompt: 'Run the dialer.',
			createdAt: at('2026-11-27T10:40:00.000Z'),
			config: { [SCHEDULED_FOR_CONFIG_KEY]: TICK },
		}
		const out = withRunTiming(retry, at('2026-11-27T10:45:00.000Z'))
		expect(out).toContain('scheduled 2026-11-27T10:00:00.000Z')
		expect(out).toContain('admitted 2026-11-27T10:40:00.000Z')
		expect(out).toContain('queue wait 5 min.')
		// And a retry that starts at once gets no line, so it still reads as late.
		expect(withRunTiming(retry, at('2026-11-27T10:40:10.000Z'))).toBe('Run the dialer.')
	})

	it('adds nothing to sessions that no trigger scheduled, or on a resume', () => {
		expect(withRunTiming({ ...base, config: {} }, at('2026-11-27T11:00:00Z'))).toBe(
			'Run the dialer.',
		)
		expect(withRunTiming({ ...base, config: null }, at('2026-11-27T11:00:00Z'))).toBe(
			'Run the dialer.',
		)
		expect(
			withRunTiming(
				{ ...base, config: { [SCHEDULED_FOR_CONFIG_KEY]: 'not a date' } },
				at('2026-11-27T11:00:00Z'),
			),
		).toBe('Run the dialer.')
		expect(withRunTiming({ ...base, config: { [SCHEDULED_FOR_CONFIG_KEY]: TICK } }, null)).toBe(
			'Run the dialer.',
		)
	})
})
