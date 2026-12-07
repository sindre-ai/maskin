import { useActors } from '@/hooks/use-actors'
import { useWorkspaceSessions } from '@/hooks/use-sessions'
import { RUNNING_STATUSES, getActiveAgentSessions, isWorkingNow } from '@/lib/agent-status'
import { useEffect, useMemo, useState } from 'react'

export interface ActiveAgent {
	actorId: string
	name: string
	type: string
	sessionId: string
	currentActivity: string | null
	startedAt: string | null
}

// How often the list is reloaded and the clock re-read. The 60 second rule needs both: a fresh
// step time, and a "now" that moves on without a reload.
const REFRESH_MS = 15_000

// Only sessions that are executing and have logged a step in the last 60 seconds count (the
// same rule as the chat list row line). Pending and starting sessions are waiting for a slot
// (a burst of retries can leave dozens there), and a running session that has gone quiet is not
// doing anything, so counting them made the sidebar claim far more work than was running. They
// read Queued everywhere else.
export function useActiveAgents(workspaceId: string) {
	const sessionsQuery = useWorkspaceSessions(workspaceId, { refetchIntervalMs: REFRESH_MS })
	const actorsQuery = useActors(workspaceId, { enabled: !!workspaceId })
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), REFRESH_MS)
		return () => clearInterval(timer)
	}, [])

	const working = useMemo(
		() => (sessionsQuery.data ?? []).filter((s) => isWorkingNow(s, now)),
		[sessionsQuery.data, now],
	)

	const agents = useMemo<ActiveAgent[]>(() => {
		const active = getActiveAgentSessions(working, RUNNING_STATUSES)
		const actorsById = new Map((actorsQuery.data ?? []).map((a) => [a.id, a]))
		return active
			.map((session) => {
				const actor = actorsById.get(session.actorId)
				return {
					actorId: session.actorId,
					name: actor?.name ?? 'Agent',
					type: actor?.type ?? 'agent',
					sessionId: session.id,
					currentActivity: session.currentActivity,
					startedAt: session.startedAt,
				}
			})
			.sort((a, b) => {
				const at = new Date(a.startedAt ?? 0).getTime()
				const bt = new Date(b.startedAt ?? 0).getTime()
				if (bt !== at) return bt - at
				return a.name.localeCompare(b.name)
			})
	}, [working, actorsQuery.data])

	// `agents` is one row per *agent* — getActiveAgentSessions collapses an
	// actor's live sessions down to its most recent one — so it cannot answer
	// "how many sessions are running". That count has to come off the raw list.
	const activeSessionCount = working.length

	return {
		agents,
		activeSessionCount,
		isLoading: sessionsQuery.isLoading,
		isError: sessionsQuery.isError,
	}
}
