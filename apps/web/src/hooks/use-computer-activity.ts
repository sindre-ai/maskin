import { type ComputerActivityRow, computerActivityRows } from '@/lib/computer-activity'
import { useState } from 'react'
import { PAGE_SIZE, useSessionActivityLogs } from './use-session-activity-logs'
import { useActiveSessionsForConversation } from './use-sessions'

// A session on its way up has no logs yet; it is not "earlier" activity.
const STARTING = new Set(['pending', 'starting', 'queued'])

/**
 * What one agent did in this chat: the commands it ran and the files it read, newest last.
 * Reads the agent's running session. With none running, the newest finished one shows by
 * default, so a reload never says "Nothing yet" for an agent that did work. Older sessions of
 * the same chat come one at a time through `showEarlier`, so opening the tab does not fetch a
 * whole chat's history.
 */
export function useComputerActivity(workspaceId: string, conversationId: string, agentId: string) {
	const { data: sessions } = useActiveSessionsForConversation(workspaceId, conversationId)
	const [earlierShown, setEarlierShown] = useState(0)

	// Newest first, as the sessions route returns them.
	const mine = (sessions ?? []).filter((s) => s.actorId === agentId)
	const live = mine.filter((s) => s.status === 'running')
	const finished = mine.filter((s) => s.status !== 'running' && !STARTING.has(s.status))
	const finishedShown = (live.length > 0 ? 0 : 1) + earlierShown
	const watched = [...live, ...finished.slice(0, finishedShown)]

	const { queries, loadOlder, backfill } = useSessionActivityLogs(
		workspaceId,
		watched.map((s) => s.id),
		null,
		new Set(live.map((s) => s.id)),
	)

	// Oldest session first, so the list reads top to bottom in time.
	const rows: ComputerActivityRow[] = watched
		.map((session, i) => ({ session, logs: queries[i]?.data ?? [] }))
		.sort((a, b) => (a.session.createdAt ?? '').localeCompare(b.session.createdAt ?? ''))
		.flatMap(({ logs }) => computerActivityRows(logs))

	const oldest = watched[watched.length - 1]
	const oldestLogs = oldest ? (queries[watched.length - 1]?.data ?? []) : []
	const oldestBackfill = oldest ? backfill.get(oldest.id) : undefined
	const moreSessions = finishedShown < finished.length
	// A session holds more than one page of logs only when a full page came back.
	const morePages = oldestBackfill?.hasOlder ?? oldestLogs.length >= PAGE_SIZE

	return {
		rows,
		isLoading: watched.length > 0 && queries.some((q) => q.isLoading),
		hasEarlier: moreSessions || (Boolean(oldest) && morePages && !oldestBackfill?.exhausted),
		isLoadingEarlier: oldestBackfill?.isLoading ?? false,
		showEarlier: () => {
			if (moreSessions) setEarlierShown((n) => n + 1)
			else if (oldest) void loadOlder(oldest.id)
		},
	}
}
