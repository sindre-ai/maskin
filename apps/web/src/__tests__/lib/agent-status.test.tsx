import {
	AgentStatusPill,
	getPortraitStatus,
	portraitStatusToFilter,
} from '@/components/agents/agent-portrait-card'
import {
	ACTIVE_SESSION_STATUSES,
	deriveAgentDisplay,
	deriveAgentKind,
	deriveAgentStatus,
	getActiveAgentSessions,
	getLatestSession,
	groupSessionsByAgent,
	isActive,
	isRunning,
	isWorkingNow,
} from '@/lib/agent-status'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

interface TestSession {
	actorId: string
	status: string
	createdAt: string | null
}

function session(overrides: Partial<TestSession> & { actorId: string }): TestSession {
	return {
		status: 'completed',
		createdAt: new Date().toISOString(),
		...overrides,
	}
}

describe('groupSessionsByAgent', () => {
	it('groups sessions by actorId', () => {
		const sessions = [
			session({ actorId: 'a1' }),
			session({ actorId: 'a2' }),
			session({ actorId: 'a1' }),
		]
		const grouped = groupSessionsByAgent(sessions)
		expect(grouped.get('a1')).toHaveLength(2)
		expect(grouped.get('a2')).toHaveLength(1)
	})

	it('sorts sessions by createdAt descending', () => {
		const sessions = [
			session({ actorId: 'a1', createdAt: '2025-01-01T00:00:00Z' }),
			session({ actorId: 'a1', createdAt: '2025-01-03T00:00:00Z' }),
			session({ actorId: 'a1', createdAt: '2025-01-02T00:00:00Z' }),
		]
		const grouped = groupSessionsByAgent(sessions)
		const sorted = grouped.get('a1') ?? []
		expect(sorted[0].createdAt).toBe('2025-01-03T00:00:00Z')
		expect(sorted[1].createdAt).toBe('2025-01-02T00:00:00Z')
		expect(sorted[2].createdAt).toBe('2025-01-01T00:00:00Z')
	})

	it('returns empty map for empty array', () => {
		expect(groupSessionsByAgent([]).size).toBe(0)
	})
})

describe('deriveAgentStatus', () => {
	it('returns idle when agent has no sessions', () => {
		const map = new Map<string, TestSession[]>()
		expect(deriveAgentStatus('a1', map)).toBe('idle')
	})

	it('returns idle when agent has empty sessions array', () => {
		const map = new Map([['a1', [] as TestSession[]]])
		expect(deriveAgentStatus('a1', map)).toBe('idle')
	})

	it('returns working when agent has a running session', () => {
		const map = new Map([['a1', [session({ actorId: 'a1', status: 'running' })]]])
		expect(deriveAgentStatus('a1', map)).toBe('working')
	})

	it('returns queued when agent has only a starting session (waiting for a slot)', () => {
		const map = new Map([['a1', [session({ actorId: 'a1', status: 'starting' })]]])
		expect(deriveAgentStatus('a1', map)).toBe('queued')
	})

	it('returns queued when agent has only a pending session', () => {
		const map = new Map([['a1', [session({ actorId: 'a1', status: 'pending' })]]])
		expect(deriveAgentStatus('a1', map)).toBe('queued')
	})

	it('returns queued, not idle, when agent has only a queued session', () => {
		const map = new Map([['a1', [session({ actorId: 'a1', status: 'queued' })]]])
		expect(deriveAgentStatus('a1', map)).toBe('queued')
	})

	it('returns working when agent has a snapshotting session', () => {
		const map = new Map([['a1', [session({ actorId: 'a1', status: 'snapshotting' })]]])
		expect(deriveAgentStatus('a1', map)).toBe('working')
	})

	it('returns working when a running session sits next to a queued one', () => {
		const map = new Map([
			[
				'a1',
				[
					session({ actorId: 'a1', status: 'queued' }),
					session({ actorId: 'a1', status: 'running' }),
				],
			],
		])
		expect(deriveAgentStatus('a1', map)).toBe('working')
	})

	it('returns failed when latest session failed', () => {
		const map = new Map([['a1', [session({ actorId: 'a1', status: 'failed' })]]])
		expect(deriveAgentStatus('a1', map)).toBe('failed')
	})

	it('returns failed when latest session timed out', () => {
		const map = new Map([['a1', [session({ actorId: 'a1', status: 'timeout' })]]])
		expect(deriveAgentStatus('a1', map)).toBe('failed')
	})

	it('returns idle when latest session completed', () => {
		const map = new Map([['a1', [session({ actorId: 'a1', status: 'completed' })]]])
		expect(deriveAgentStatus('a1', map)).toBe('idle')
	})
})

describe('getActiveAgentSessions', () => {
	it('keeps only sessions that are running, not queued ones', () => {
		const sessions = [
			session({ actorId: 'a1', status: 'running' }),
			session({ actorId: 'a2', status: 'completed' }),
			session({ actorId: 'a3', status: 'failed' }),
			session({ actorId: 'a4', status: 'pending' }),
		]
		const active = getActiveAgentSessions(sessions)
		expect(active.map((s) => s.actorId)).toEqual(['a1'])
	})

	it('deduplicates on actorId keeping the most recent', () => {
		const older = session({
			actorId: 'a1',
			status: 'running',
			createdAt: '2025-01-01T00:00:00Z',
		})
		const newer = session({
			actorId: 'a1',
			status: 'running',
			createdAt: '2025-01-02T00:00:00Z',
		})
		const active = getActiveAgentSessions([older, newer])
		expect(active).toHaveLength(1)
		expect(active[0]).toBe(newer)
	})

	it('returns empty array when no sessions are active', () => {
		const sessions = [
			session({ actorId: 'a1', status: 'completed' }),
			session({ actorId: 'a2', status: 'failed' }),
		]
		expect(getActiveAgentSessions(sessions)).toEqual([])
	})

	it('returns empty array for empty input', () => {
		expect(getActiveAgentSessions([])).toEqual([])
	})

	it('treats null createdAt as epoch 0 when comparing', () => {
		const withDate = session({
			actorId: 'a1',
			status: 'running',
			createdAt: '2025-01-01T00:00:00Z',
		})
		const withoutDate = session({ actorId: 'a1', status: 'running', createdAt: null })
		const active = getActiveAgentSessions([withoutDate, withDate])
		expect(active).toHaveLength(1)
		expect(active[0]).toBe(withDate)
	})
})

describe('getLatestSession', () => {
	it('returns undefined when agent has no sessions', () => {
		const map = new Map<string, TestSession[]>()
		expect(getLatestSession('a1', map)).toBeUndefined()
	})

	it('returns active session when one exists', () => {
		const active = session({ actorId: 'a1', status: 'running' })
		const completed = session({ actorId: 'a1', status: 'completed' })
		const map = new Map([['a1', [completed, active]]])
		expect(getLatestSession('a1', map)).toBe(active)
	})

	it('returns most recent session when none active', () => {
		const first = session({ actorId: 'a1', status: 'completed', createdAt: '2025-01-01T00:00:00Z' })
		const second = session({
			actorId: 'a1',
			status: 'completed',
			createdAt: '2025-01-02T00:00:00Z',
		})
		// groupSessionsByAgent sorts descending, so second would be first in array
		const map = new Map([['a1', [second, first]]])
		expect(getLatestSession('a1', map)).toBe(second)
	})
})

describe('deriveAgentKind', () => {
	it('returns the first line of the description', () => {
		expect(deriveAgentKind({ description: 'Technical architect\nOwns decisions' })).toBe(
			'Technical architect',
		)
	})

	it('strips surrounding whitespace from the role line', () => {
		expect(deriveAgentKind({ description: '  Researcher  ' })).toBe('Researcher')
	})

	it('returns Agent when there is no description', () => {
		expect(deriveAgentKind({ description: null })).toBe('Agent')
		expect(deriveAgentKind({})).toBe('Agent')
	})

	it('returns Agent for a blank description', () => {
		expect(deriveAgentKind({ description: '   ' })).toBe('Agent')
	})
})

describe('isWorkingNow', () => {
	const now = Date.parse('2026-12-03T12:00:00Z')
	const ago = (ms: number) => new Date(now - ms).toISOString()

	it('is true for a running session with a step in the last 60 seconds', () => {
		expect(isWorkingNow({ status: 'running', last_step_at: ago(59_000) }, now)).toBe(true)
	})

	it('is false once the last step is older than 60 seconds', () => {
		expect(isWorkingNow({ status: 'running', last_step_at: ago(61_000) }, now)).toBe(false)
	})

	it('is false with no step time, an unreadable one, or a session that is not running', () => {
		expect(isWorkingNow({ status: 'running', last_step_at: null }, now)).toBe(false)
		expect(isWorkingNow({ status: 'running' }, now)).toBe(false)
		expect(isWorkingNow({ status: 'running', last_step_at: 'not a date' }, now)).toBe(false)
		expect(isWorkingNow({ status: 'pending', last_step_at: ago(1_000) }, now)).toBe(false)
	})
})

// The agreement contract: one active set, one display map, one motion set. These pin the
// decisions (queued is active but not Running) so a surface cannot drift from the others.
describe('agent status agreement', () => {
	const ALL = ['pending', 'starting', 'queued', 'running', 'snapshotting'] as const
	const RUNNING = ['running', 'snapshotting']
	const QUEUED = ['pending', 'queued', 'starting']

	it('the active set is pending, starting, queued, running and snapshotting', () => {
		expect([...ACTIVE_SESSION_STATUSES].sort()).toEqual([...ALL].sort())
	})

	it.each(ALL)('%s is active', (status) => {
		expect(isActive(status)).toBe(true)
	})

	it.each(['completed', 'failed', 'timeout', 'paused', 'waiting_for_input', null, undefined])(
		'%s is not active',
		(status) => {
			expect(isActive(status)).toBe(false)
		},
	)

	it.each(RUNNING)('%s is running and renders Running', (status) => {
		expect(isRunning(status)).toBe(true)
		expect(deriveAgentDisplay(status)).toBe('running')
	})

	it.each(QUEUED)('%s is active but not running, and renders Queued', (status) => {
		expect(isActive(status)).toBe(true)
		expect(isRunning(status)).toBe(false)
		expect(deriveAgentDisplay(status)).toBe('queued')
	})

	// The Working chip on the index counts Running agents only; a queued agent sits in
	// Idle with a Queued pill, so the chip, the sidebar count and the label agree.
	it('puts a queued agent in the Idle bucket, never Working', () => {
		expect(portraitStatusToFilter('queued')).toBe('idle')
		expect(portraitStatusToFilter('running')).toBe('working')
	})

	it('maps no session, failed, timeout and completed', () => {
		expect(deriveAgentDisplay(undefined)).toBe('idle')
		expect(deriveAgentDisplay('failed')).toBe('failed')
		expect(deriveAgentDisplay('timeout')).toBe('failed')
		expect(deriveAgentDisplay('completed')).toBe('done')
	})

	// The agents index and the agent detail card both read deriveAgentStatus, then
	// getPortraitStatus, then the pill: the same chain, so the same word.
	it.each([
		...RUNNING.map((s) => [s, 'Running'] as const),
		...QUEUED.map((s) => [s, 'Queued'] as const),
	])('index and detail card read %s as %s', (status, label) => {
		const map = new Map([['a1', [session({ actorId: 'a1', status })]]])
		const portrait = getPortraitStatus({}, deriveAgentStatus('a1', map))
		render(<AgentStatusPill status={portrait} />)
		expect(screen.getByText(label)).toBeInTheDocument()
	})
})
