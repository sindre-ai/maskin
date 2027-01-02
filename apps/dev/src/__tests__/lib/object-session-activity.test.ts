import { describe, expect, it } from 'vitest'
import { SESSION_LOG_RETENTION_MS, sessionLogsKept } from '../../lib/object-session-activity'

const NOW = Date.parse('2026-12-25T12:00:00Z')
const daysAgo = (days: number) => new Date(NOW - days * 24 * 60 * 60 * 1000)

describe('sessionLogsKept', () => {
	it('keeps the logs of a live session', () => {
		expect(
			sessionLogsKept({ interactive: false, completedAt: null, logsPrunedAt: null }, NOW),
		).toBe(true)
	})

	it('keeps an ended session for 30 days', () => {
		expect(
			sessionLogsKept({ interactive: false, completedAt: daysAgo(29), logsPrunedAt: null }, NOW),
		).toBe(true)
		expect(
			sessionLogsKept(
				{
					interactive: false,
					completedAt: new Date(NOW - SESSION_LOG_RETENTION_MS),
					logsPrunedAt: null,
				},
				NOW,
			),
		).toBe(true)
	})

	it('drops the box once the cleanup is due or has run', () => {
		expect(
			sessionLogsKept({ interactive: false, completedAt: daysAgo(31), logsPrunedAt: null }, NOW),
		).toBe(false)
		expect(
			sessionLogsKept(
				{ interactive: false, completedAt: daysAgo(2), logsPrunedAt: daysAgo(1) },
				NOW,
			),
		).toBe(false)
	})

	it('never expires an interactive chat session', () => {
		expect(
			sessionLogsKept({ interactive: true, completedAt: daysAgo(90), logsPrunedAt: null }, NOW),
		).toBe(true)
	})
})
