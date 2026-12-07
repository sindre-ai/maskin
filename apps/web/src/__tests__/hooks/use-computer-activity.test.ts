import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const sessionsState = vi.hoisted(() => ({
	data: [] as { id: string; actorId: string; status: string; createdAt: string }[],
}))
const watchedCalls = vi.hoisted(() => ({ ids: [] as string[][] }))

vi.mock('@/hooks/use-sessions', () => ({
	useActiveSessionsForConversation: () => ({ data: sessionsState.data }),
}))
vi.mock('@/hooks/use-session-activity-logs', () => ({
	PAGE_SIZE: 500,
	useSessionActivityLogs: (_workspaceId: string, ids: string[]) => {
		watchedCalls.ids.push(ids)
		return {
			queries: ids.map(() => ({ data: [], isLoading: false })),
			loadOlder: vi.fn(),
			backfill: new Map(),
		}
	},
}))

import { useComputerActivity } from '@/hooks/use-computer-activity'

const session = (id: string, status: string, actorId = 'a1') => ({
	id,
	actorId,
	status,
	createdAt: `2026-12-05T20:0${id.slice(1)}:00.000Z`,
})

const lastWatched = () => watchedCalls.ids[watchedCalls.ids.length - 1]

describe('useComputerActivity()', () => {
	beforeEach(() => {
		watchedCalls.ids = []
	})

	it('shows the newest finished session when none is running, then one more at a time', () => {
		// Newest first, as the sessions route returns them.
		sessionsState.data = [
			session('s3', 'completed'),
			session('s2', 'completed'),
			session('s1', 'failed'),
		]
		const { result } = renderHook(() => useComputerActivity('ws', 'c1', 'a1'))

		expect(lastWatched()).toEqual(['s3'])
		expect(result.current.hasEarlier).toBe(true)

		act(() => result.current.showEarlier())
		expect(lastWatched()).toEqual(['s3', 's2'])

		act(() => result.current.showEarlier())
		expect(lastWatched()).toEqual(['s3', 's2', 's1'])
		expect(result.current.hasEarlier).toBe(false)
	})

	it('shows only the running session while one runs, with finished ones behind Show earlier', () => {
		sessionsState.data = [session('s4', 'running'), session('s3', 'completed')]
		const { result } = renderHook(() => useComputerActivity('ws', 'c1', 'a1'))

		expect(lastWatched()).toEqual(['s4'])
		expect(result.current.hasEarlier).toBe(true)

		act(() => result.current.showEarlier())
		expect(lastWatched()).toEqual(['s4', 's3'])
	})

	it('leaves out other agents and sessions that are still starting', () => {
		sessionsState.data = [session('s2', 'starting'), session('s1', 'completed', 'a2')]
		const { result } = renderHook(() => useComputerActivity('ws', 'c1', 'a1'))

		expect(lastWatched()).toEqual([])
		expect(result.current.rows).toEqual([])
		expect(result.current.hasEarlier).toBe(false)
	})
})
