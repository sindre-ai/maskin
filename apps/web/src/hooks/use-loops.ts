import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { api } from '../lib/api'
import { type FlowPeriod, resolvePeriod, todayIn } from '../lib/flow-period'
import { queryKeys } from '../lib/query-keys'

export function useLoops(workspaceId: string, options?: { enabled?: boolean }) {
	return useQuery({
		queryKey: queryKeys.loops.all(workspaceId),
		queryFn: () => api.loops.list(workspaceId),
		select: (data) => data.loops,
		enabled: options?.enabled,
	})
}

/** One flow, fetched on its own so the page does not wait on every flow in the workspace. */
/** How often a flow counted for a period that ends today is asked for again, so the count moves with the clock. */
const MOVING_PERIOD_REFRESH_MS = 30_000

/**
 * One flow. With a `period`, its targets are counted for that period; the days are worked out each
 * time the query runs, so Last 7 days still ends today after midnight. A period that ends today is
 * refreshed every 30 seconds.
 */
export function useLoop(id: string, workspaceId: string, period?: FlowPeriod) {
	const resolved = () => (period ? resolvePeriod(period) : null)
	return useQuery({
		queryKey: queryKeys.loops.detail(
			workspaceId,
			id,
			period
				? period.id === 'custom'
					? `custom:${period.from}:${period.to}`
					: period.id
				: undefined,
		),
		queryFn: () => api.loops.get(id, workspaceId, resolved() ?? undefined),
		select: (data) => data.loops.find((l) => l.id === id),
		enabled: !!id && !!workspaceId,
		// Changing the period keeps the last numbers on screen until the new ones arrive.
		placeholderData: keepPreviousData,
		refetchInterval: () => {
			const range = resolved()
			return range && range.to === todayIn() ? MOVING_PERIOD_REFRESH_MS : false
		},
	})
}

export function useLoopActivity(
	loopId: string,
	workspaceId: string,
	{ enabled = true }: { enabled?: boolean } = {},
) {
	return useQuery({
		queryKey: queryKeys.loops.activity(workspaceId, loopId),
		queryFn: () => api.loops.activity(loopId, workspaceId),
		enabled: enabled && !!loopId,
		select: (data) => data.events,
	})
}

// The relationships and objects endpoints return at most 100 rows a call; a flow can hold
// hundreds of items, so the readers below walk every page.
const PAGE_SIZE = 100
/** A flow past this many members is cut off, so a runaway flow cannot fan out hundreds of calls. */
const MAX_MEMBERS = 2_000

/** How many pages of links are asked for at once: the pages are independent under a snapshot. */
const WALK_WIDTH = 4

type Edge = Awaited<ReturnType<typeof api.relationships.list>>[number]

/** Every `in_loop` link from this flow (narrowed by `extra`), read a few pages at a time. */
async function walkLoopEdges(
	workspaceId: string,
	loopId: string,
	extra: Record<string, string> = {},
): Promise<Edge[]> {
	// A fixed snapshot keeps the page order stable while the walk is under way.
	const snapshotAt = new Date().toISOString()
	const edges = new Map<string, Edge>()
	for (let offset = 0; edges.size < MAX_MEMBERS; offset += PAGE_SIZE * WALK_WIDTH) {
		const pages = await Promise.all(
			Array.from({ length: WALK_WIDTH }, (_, i) =>
				api.relationships.list(workspaceId, {
					source_id: loopId,
					type: 'in_loop',
					limit: String(PAGE_SIZE),
					offset: String(offset + i * PAGE_SIZE),
					order: 'asc',
					snapshot_at: snapshotAt,
					...extra,
				}),
			),
		)
		for (const page of pages) for (const edge of page ?? []) edges.set(edge.id, edge)
		// A short page is the last one: anything after it is empty.
		if (pages.some((page) => (page?.length ?? 0) < PAGE_SIZE)) break
	}
	return [...edges.values()]
}

/**
 * Every item in this flow. A flow can hold thousands, so read it only when something needs the
 * whole list (the Items tab): the counts come from the flow itself, and the other blocks ask
 * for just the links and items they use.
 */
export function useLoopMembership(
	workspaceId: string,
	loopId: string,
	{ enabled = true }: { enabled?: boolean } = {},
) {
	return useQuery({
		queryKey: [...queryKeys.relationships.all(workspaceId), 'loop-members', loopId],
		queryFn: async () => {
			const all = await walkLoopEdges(workspaceId, loopId)
			return {
				itemIds: all.filter((e) => e.targetType !== 'file').map((e) => e.targetId),
				fileIds: all.filter((e) => e.targetType === 'file').map((e) => e.targetId),
			}
		},
		enabled: enabled && !!workspaceId && !!loopId,
	})
}

/** The files attached to this flow (its briefings and views), without walking its items. */
export function useLoopFileIds(workspaceId: string, loopId: string) {
	return useQuery({
		queryKey: [...queryKeys.relationships.all(workspaceId), 'loop-files', loopId],
		queryFn: async () => {
			const edges = await walkLoopEdges(workspaceId, loopId, { target_type: 'file' })
			return edges.map((e) => e.targetId)
		},
		enabled: !!workspaceId && !!loopId,
	})
}

/** Which of these items belong to the flow: one call per 100 candidates, none for no candidates. */
export function useLoopMembersAmong(
	workspaceId: string,
	loopId: string,
	candidateIds: readonly string[],
) {
	const ids = [...new Set(candidateIds)].sort()
	return useQuery({
		queryKey: [
			...queryKeys.relationships.all(workspaceId),
			'loop-members-among',
			loopId,
			ids.join(','),
		],
		queryFn: async () => {
			const chunks: string[][] = []
			for (let i = 0; i < ids.length; i += PAGE_SIZE) chunks.push(ids.slice(i, i + PAGE_SIZE))
			const pages = await Promise.all(
				chunks.map((chunk) =>
					api.relationships.list(workspaceId, {
						source_id: loopId,
						type: 'in_loop',
						target_ids: chunk.join(','),
						limit: String(PAGE_SIZE),
					}),
				),
			)
			return pages.flat().map((e) => e.targetId)
		},
		enabled: !!workspaceId && !!loopId && ids.length > 0,
	})
}

/** The items with these ids, fetched a page at a time. */
export function useObjectsByIds(workspaceId: string, ids: readonly string[]) {
	return useQuery({
		queryKey: [...queryKeys.objects.all(workspaceId), 'by-ids', [...ids].sort().join(',')],
		queryFn: async () => {
			const chunks: string[][] = []
			for (let i = 0; i < ids.length; i += PAGE_SIZE) chunks.push(ids.slice(i, i + PAGE_SIZE))
			const pages = await Promise.all(
				chunks.map((chunk) =>
					api.objects.list(workspaceId, { ids: chunk.join(','), limit: String(PAGE_SIZE) }),
				),
			)
			return pages.flat()
		},
		enabled: !!workspaceId && ids.length > 0,
	})
}
