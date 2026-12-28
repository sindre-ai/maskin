import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { commentShape, trackCommentPosted } from '../lib/analytics'
import { type CreateCommentInput, type EventResponse, type ObjectResponse, api } from '../lib/api'
import { errorSentence } from '../lib/error-sentence'
import { queryKeys } from '../lib/query-keys'

export function useEvents(workspaceId: string, filters?: Record<string, string>) {
	return useQuery({
		queryKey: queryKeys.events.history(workspaceId, filters),
		queryFn: () => api.events.history(workspaceId, filters),
	})
}

export function useEntityEvents(
	workspaceId: string,
	entityId: string,
	{ enabled = true }: { enabled?: boolean } = {},
) {
	return useQuery({
		queryKey: queryKeys.events.byEntity(entityId),
		queryFn: () => api.events.history(workspaceId, { entity_id: entityId, limit: '50' }),
		enabled: enabled && !!entityId,
	})
}

// Shared across both comment-posting paths: the simple hook below, and the
// attachment-aware queue in `pending-comments-context.tsx`. Keeping the
// taxonomy contract in one place stops the two paths from drifting.
export function trackCommentPostedFor(
	queryClient: ReturnType<typeof useQueryClient>,
	entityId: string,
	data: CreateCommentInput,
	flowId: string | null,
): void {
	const cached = queryClient.getQueryData<ObjectResponse>(queryKeys.objects.detail(entityId))
	const type = cached?.type
	if (type !== 'bet' && type !== 'task' && type !== 'insight' && type !== 'knowledge') return
	trackCommentPosted({
		entity_id: entityId,
		entity_type: type,
		is_reply: data.parent_event_id !== undefined,
		attachment_count: data.attachment_file_ids?.length ?? 0,
		// Shape only, never the text. Both submit paths feed through here so the
		// contract stays in one place.
		...commentShape(data.content),
		flow_id: flowId,
	})
}

export function useCreateComment(workspaceId: string, entityId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (data: CreateCommentInput) => api.events.create(workspaceId, data),
		onSuccess: (_result, variables) => {
			queryClient.invalidateQueries({ queryKey: queryKeys.events.byEntity(entityId) })
			// The timeline reads comments from the graph, whose SSE refresh trails one window.
			queryClient.invalidateQueries({ queryKey: queryKeys.objects.graph(entityId) })
			trackCommentPostedFor(queryClient, entityId, variables, null)
		},
		// Without this a rejected POST is indistinguishable from nothing
		// happening: the composer only resets `onSuccess`, so the comment stays
		// in the box and the user re-clicks Send forever with no explanation.
		onError: (err) => {
			toast.error(errorSentence(err, 'Could not post your comment'))
		},
	})
}

const OBJECT_ENTITY_TYPES = new Set(['bet', 'task', 'insight'])
const OBJECT_ACTIONS = new Set(['created', 'updated', 'status_changed'])
const FILE_ACTIONS = new Set(['created', 'updated'])

export interface AffectedObject {
	entityId: string
	entityType: string
	title: string | null
	actions: string[]
}

export interface ProducedFile {
	fileId: string
	name: string | null
	mimeType: string | null
	sizeBytes: number | null
}

function deriveAffectedObjects(events: EventResponse[]): AffectedObject[] {
	const map = new Map<string, AffectedObject>()

	for (const event of events) {
		if (!OBJECT_ENTITY_TYPES.has(event.entityType)) continue
		if (!OBJECT_ACTIONS.has(event.action)) continue

		const existing = map.get(event.entityId)
		if (existing) {
			if (!existing.actions.includes(event.action)) {
				existing.actions.push(event.action)
			}
			// Prefer a title from data if we don't have one yet
			if (!existing.title && event.data) {
				existing.title = (event.data as Record<string, unknown>).title as string | null
			}
		} else {
			map.set(event.entityId, {
				entityId: event.entityId,
				entityType: event.entityType,
				title: event.data
					? (((event.data as Record<string, unknown>).title as string | null) ?? null)
					: null,
				actions: [event.action],
			})
		}
	}

	return Array.from(map.values())
}

// Derives the file half of "what a session produced" from the events feed —
// file `created` / `updated` events during the session's time window. The
// object half stays in `deriveAffectedObjects`; the two together are the shape
// the S2 `<ProducedPane>` and the Session Sheet's `Produced` section both read.
function deriveProducedFiles(events: EventResponse[]): ProducedFile[] {
	const map = new Map<string, ProducedFile>()
	for (const event of events) {
		if (event.entityType !== 'file') continue
		if (!FILE_ACTIONS.has(event.action)) continue
		if (map.has(event.entityId)) continue
		const data = (event.data ?? {}) as Record<string, unknown>
		map.set(event.entityId, {
			fileId: event.entityId,
			name: (data.name as string | null) ?? null,
			mimeType: (data.mimeType as string | null) ?? null,
			sizeBytes: (data.sizeBytes as number | null) ?? null,
		})
	}
	return Array.from(map.values())
}

/**
 * Given a session's [startedAt, completedAt] window, returns everything it
 * produced — objects (`affectedObjects` / `producedObjects` alias) plus files
 * (`producedFiles`). One events fetch per session; the S2 `<ProducedPane>` on
 * chat detail and the Session Sheet's `Produced` section both consume this
 * same shape (task 5 acceptance criteria: "extended to include files … Reused
 * across chat detail + session sheet — no duplicate fetch").
 *
 * The chat-detail pane's chat-level aggregate iterates sessions and lets
 * TanStack Query de-dupe repeats via the `after/before` key, so a session sheet
 * opened for a session already listed in the pane hits the cache.
 */
export function useSessionAffectedObjects(
	startedAt: string | null,
	completedAt: string | null,
	workspaceId: string,
	enabled = true,
) {
	const filters = startedAt
		? {
				after: startedAt,
				...(completedAt ? { before: completedAt } : {}),
			}
		: undefined

	const query = useQuery({
		queryKey: ['sessions', 'affected-objects', startedAt, completedAt],
		queryFn: () => api.events.historyUpTo(workspaceId, filters ?? {}, 200),
		enabled: enabled && !!startedAt,
	})

	const affectedObjects = query.data ? deriveAffectedObjects(query.data) : []
	const producedFiles = query.data ? deriveProducedFiles(query.data) : []

	return {
		...query,
		affectedObjects,
		// `producedObjects` is the S2 alias — same array as `affectedObjects`,
		// but names the concept the pane copy uses ("Objects · <n>") rather
		// than the older "objects affected" phrasing.
		producedObjects: affectedObjects,
		producedFiles,
	}
}
