import { serializeSearchState } from '@/lib/search/url-state'
import { useNavigate } from '@tanstack/react-router'
import { useCallback } from 'react'

/**
 * Hands a list's words and filters to the Search page. Only filters the Search page has are
 * passed on: item types and people or agents in a chat. The rest stay on the list.
 */
export function useSearchEverything(workspaceId: string) {
	const navigate = useNavigate()
	return useCallback(
		(words: string, filters: { types?: string[]; participants?: string[] } = {}) => {
			navigate({
				to: '/$workspaceId/search',
				params: { workspaceId },
				search: serializeSearchState({
					text: words,
					types: filters.types ?? [],
					statuses: [],
					participants: filters.participants ?? [],
					updated: '',
					sort: 'rel',
				}),
			})
		},
		[navigate, workspaceId],
	)
}
