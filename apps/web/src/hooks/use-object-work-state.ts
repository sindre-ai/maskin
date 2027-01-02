import { isSessionIdleAwaitingInput } from '@/components/agents/session-log-transcript'
import { useObjectGraph } from '@/hooks/use-objects'
import { useSessionLogs } from '@/hooks/use-sessions'
import type { ObjectResponse } from '@/lib/api'
import {
	type BetWorkState,
	type WorkItem,
	type WorkStateResult,
	deriveBetWorkState,
	deriveTaskWorkState,
} from '@/lib/work-state'
import { useCallback, useMemo } from 'react'

export type ObjectWorkStateStatus = 'loading' | 'ready' | 'unknown'

export interface ObjectWorkState {
	status: ObjectWorkStateStatus
	/** Null while loading or when the lookup failed. A failed lookup is never read as idle. */
	result: (WorkStateResult & Partial<Pick<BetWorkState, 'byState' | 'total' | 'done'>>) | null
	/** The tasks under a bet, in the order the graph returned them. */
	tasks: ObjectResponse[]
	/** The bet a task belongs to (the source of its breaks_into link), if it has one. */
	parentBet: ObjectResponse | null
	retry: () => void
}

export function toWorkItem(o: ObjectResponse, extra?: Partial<WorkItem>): WorkItem {
	return {
		id: o.id,
		type: o.type,
		title: o.title,
		status: o.status,
		driver: o.driver,
		updatedAt: o.updatedAt,
		activeSessionId: o.activeSessionId,
		// Graph rows carry no session state. A task with a session id counts as live, as the
		// existing bet roll-up reads it.
		activeSessionState: o.active_session_state ?? (o.activeSessionId ? 'running' : null),
		humanDecision: o.metadata?.human_decision === true,
		// List and graph rows carry only the status of the newest session of a claimed task.
		lastSession: o.last_session_state ? { status: o.last_session_state } : null,
		...extra,
	}
}

/**
 * Work state of the object on the page, for the banner, the chip and the Details panel. Off
 * (enabled false) it fetches and computes nothing, so the page behaves as before.
 *
 * `openAsk` is true when a decision or question for the reader is open on this object.
 */
export function useObjectWorkState({
	object,
	workspaceId,
	enabled,
	openAsk,
}: {
	object: ObjectResponse
	workspaceId: string
	enabled: boolean
	openAsk: boolean
}): ObjectWorkState {
	const graph = useObjectGraph(workspaceId, object.id, { enabled })
	const isBet = object.type === 'bet'
	const liveSessionId = enabled ? object.activeSessionId : null
	const logs = useSessionLogs(liveSessionId, workspaceId, enabled, { live: true })

	const { tasks, parentBet } = useMemo(() => {
		const rels = graph.data?.relationships ?? []
		const connected = graph.data?.connected_objects ?? []
		const childIds = new Set<string>()
		let parentId: string | null = null
		for (const rel of rels) {
			if (rel.type !== 'breaks_into') continue
			if (rel.sourceId === object.id) childIds.add(rel.targetId)
			if (rel.targetId === object.id) parentId = rel.sourceId
		}
		return {
			tasks: connected.filter((o) => o.type === 'task' && childIds.has(o.id)),
			parentBet: parentId ? (connected.find((o) => o.id === parentId) ?? null) : null,
		}
	}, [graph.data, object.id])

	const { refetch: refetchGraph } = graph
	const { refetch: refetchLogs } = logs
	const retry = useCallback(() => {
		void refetchGraph()
		if (liveSessionId) void refetchLogs()
	}, [refetchGraph, refetchLogs, liveSessionId])

	const awaitingInput = useMemo(() => isSessionIdleAwaitingInput(logs.data ?? []), [logs.data])

	const lookupFailed = (isBet && graph.isError) || (!!liveSessionId && logs.isError)
	const loading = (isBet && graph.isLoading) || (!!liveSessionId && logs.isLoading)

	const result = useMemo(() => {
		if (!enabled || lookupFailed || loading) return null
		if (isBet) return deriveBetWorkState(tasks.map((t) => toWorkItem(t)))
		const last = object.last_session
		return deriveTaskWorkState(
			toWorkItem(object, {
				humanDecision: object.metadata?.human_decision === true || openAsk,
				awaitingInput,
				// Only a session that is no longer live counts as the "last" one.
				lastSession:
					last && last.id !== object.activeSessionId
						? { id: last.id, status: last.status, at: last.started_at }
						: null,
			}),
		)
	}, [enabled, lookupFailed, loading, isBet, tasks, object, openAsk, awaitingInput])

	const status: ObjectWorkStateStatus = lookupFailed ? 'unknown' : loading ? 'loading' : 'ready'
	return { status, result, tasks: isBet ? tasks : [], parentBet, retry }
}
