import { describe, expect, it } from 'vitest'
import {
	FIRST_ROUTINE_CEILING_CENTS,
	FIRST_ROUTINE_WINDOW_MS,
	type FirstRoutineFacts,
	decideFirstRoutineWindow,
} from '../../lib/first-routine-window'

const base: FirstRoutineFacts = {
	ageMs: 2 * 24 * 60 * 60 * 1000,
	plan: 'trial',
	outside: true,
	isFirstRoutine: true,
	spentCents: 0,
}

describe('decideFirstRoutineWindow', () => {
	it('is open for the first flow of a new outside trial workspace', () => {
		expect(decideFirstRoutineWindow(base)).toBe('open')
		expect(decideFirstRoutineWindow({ ...base, ageMs: 0 })).toBe('open')
		expect(decideFirstRoutineWindow({ ...base, ageMs: FIRST_ROUTINE_WINDOW_MS - 1 })).toBe('open')
	})

	it('closes on day 14', () => {
		expect(decideFirstRoutineWindow({ ...base, ageMs: FIRST_ROUTINE_WINDOW_MS })).toBe('closed')
	})

	it('stays closed for a paid plan, an internal or team workspace, and any other trigger', () => {
		expect(decideFirstRoutineWindow({ ...base, plan: 'pro' })).toBe('closed')
		expect(decideFirstRoutineWindow({ ...base, outside: false })).toBe('closed')
		expect(decideFirstRoutineWindow({ ...base, isFirstRoutine: false })).toBe('closed')
	})

	it('stops at the 4 dollar ceiling and never earlier', () => {
		expect(FIRST_ROUTINE_CEILING_CENTS).toBe(400)
		expect(decideFirstRoutineWindow({ ...base, spentCents: 399 })).toBe('open')
		expect(decideFirstRoutineWindow({ ...base, spentCents: 400 })).toBe('ceiling_reached')
	})

	it('does not report a ceiling outside the window', () => {
		expect(
			decideFirstRoutineWindow({ ...base, spentCents: 900, ageMs: FIRST_ROUTINE_WINDOW_MS + 1 }),
		).toBe('closed')
	})
})
