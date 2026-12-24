import type { ObjectSessionActivityRow } from '@/lib/api'
import { sessionActivityToRows, sessionEventToRow } from '@/lib/session-timeline-rows'
import { buildEventResponse } from '../factories'

function session(overrides: Partial<ObjectSessionActivityRow> = {}): ObjectSessionActivityRow {
	return {
		session_id: 's1',
		agent_id: 'agent-1',
		status: 'completed',
		started_at: '2026-12-01T10:00:00Z',
		finished_at: '2026-12-01T10:30:00Z',
		outcome: 'completed',
		failure_reason: null,
		result: null,
		logs_kept: true,
		...overrides,
	}
}

describe('sessionActivityToRows', () => {
	it('builds the started row from the session record and a finished row from its outcome', () => {
		const rows = sessionActivityToRows([session()])
		expect(rows.map((r) => [r.phase, r.time])).toEqual([
			['started', '2026-12-01T10:00:00Z'],
			['finished', '2026-12-01T10:30:00Z'],
		])
		expect(rows.every((r) => r.object === null)).toBe(true)
	})

	it('adds the result block only when the session posted a comment', () => {
		const withResult = sessionActivityToRows([
			session({ result: { event_id: 7, text: 'Opened the PR' } }),
		])
		expect(withResult[1]?.result).toEqual({ eventId: 7, text: 'Opened the PR' })
		const without = sessionActivityToRows([session()])
		expect(without[1]?.result).toBeNull()
	})

	it('reads a failed, timed out or stopped session as ended without a result', () => {
		for (const outcome of ['failed', 'timeout', 'stopped'] as const) {
			const rows = sessionActivityToRows([
				session({
					outcome,
					failure_reason: 'It ran out of time',
					result: { event_id: 1, text: 'x' },
				}),
			])
			expect(rows[1]?.phase).toBe('ended-without-result')
			expect(rows[1]?.result).toBeNull()
		}
	})

	it('gives a live session only a started row, and puts the Last output box on the newest session', () => {
		const rows = sessionActivityToRows([
			session({ session_id: 'live', outcome: null, finished_at: null, status: 'running' }),
			session({ session_id: 'old' }),
		])
		expect(rows.map((r) => `${r.sessionId}:${r.phase}:${r.carriesLastOutput}`)).toEqual([
			'live:started:true',
			'old:started:false',
			'old:finished:false',
		])
	})

	it('carries the logs-kept flag so an expired log never shows the box', () => {
		const rows = sessionActivityToRows([session({ logs_kept: false })])
		expect(rows.every((r) => r.logsKept === false)).toBe(true)
	})
})

describe('sessionEventToRow', () => {
	it('shows the agent and no object for a session with no linked object', () => {
		const row = sessionEventToRow(
			buildEventResponse({
				id: 5,
				action: 'session_completed',
				entityType: 'session',
				entityId: 'sess-9',
				actorId: 'agent-2',
				data: {},
			}),
		)
		expect(row).toMatchObject({ phase: 'finished', agentId: 'agent-2', sessionId: 'sess-9' })
		expect(row?.object).toBeNull()
	})

	it('names the object when a failed session says what it was started for', () => {
		const row = sessionEventToRow(
			buildEventResponse({
				action: 'session_failed',
				entityType: 'session',
				data: {
					initiated_from: { object_id: 'o1', object_title: 'Fix login', object_type: 'task' },
				},
			}),
		)
		expect(row?.phase).toBe('ended-without-result')
		expect(row?.object).toEqual({ id: 'o1', title: 'Fix login', type: 'task' })
	})

	it('ignores events that are not a session ending', () => {
		expect(
			sessionEventToRow(
				buildEventResponse({ action: 'session_credit_debited', entityType: 'session' }),
			),
		).toBeNull()
		expect(
			sessionEventToRow(buildEventResponse({ action: 'updated', entityType: 'task' })),
		).toBeNull()
	})
})
