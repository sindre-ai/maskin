import { api } from '@/lib/api'
import { chunk } from '@/lib/draft-batch'
import { extractLinkedObjectIds, showsObjectCard } from '@/lib/linked-objects'
import { queryKeys } from '@/lib/query-keys'
import { useQueries } from '@tanstack/react-query'
import { useMemo } from 'react'

/** The most links of one message read for drafts. A message with more keeps the rest as links. */
const MAX_LINKED_DRAFTS = 50

const NONE = { batches: [] as string[][], batchedIds: new Set<string>() }

/**
 * The drafts one message links, grouped for batch cards. A message that links two or more drafts
 * gets one card per ten of them instead of one card per draft; one draft keeps its own card.
 * `heldElsewhere` are links another message holds the card for: they are chips here and stay out.
 * Reads the same object queries the cards use, so nothing is fetched twice.
 */
export function useLinkedDrafts(
	workspaceId: string,
	content: string,
	heldElsewhere: ReadonlySet<string> | undefined,
	enabled: boolean,
): { batches: string[][]; batchedIds: ReadonlySet<string> } {
	const ids = useMemo(
		() =>
			enabled
				? extractLinkedObjectIds(content, MAX_LINKED_DRAFTS).filter((id) => !heldElsewhere?.has(id))
				: [],
		[enabled, content, heldElsewhere],
	)
	const objects = useQueries({
		queries: ids.map((id) => ({
			queryKey: queryKeys.objects.detail(id),
			queryFn: () => api.objects.get(id),
		})),
	})
	return useMemo(() => {
		const drafts = ids.filter((_, i) => showsObjectCard(objects[i]?.data, workspaceId))
		if (drafts.length < 2) return NONE
		return { batches: chunk(drafts), batchedIds: new Set(drafts) }
	}, [ids, objects, workspaceId])
}
