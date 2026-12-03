import { WORKING_POLL_MS, hasWorkingRow } from '@/hooks/use-conversations'
import type { ConversationListResponse } from '@/lib/api'
import type { InfiniteData } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'

function pages(
	...lists: Array<Array<{ working?: Array<{ agent_id: string; session_id: string }> }>>
) {
	return {
		pageParams: lists.map((_, i) => i),
		pages: lists.map((conversations) => ({ conversations, has_more: false })),
	} as unknown as InfiniteData<ConversationListResponse>
}

describe('hasWorkingRow', () => {
	it('is true when any loaded chat shows a working agent', () => {
		const data = pages([{}], [{}, { working: [{ agent_id: 'a', session_id: 's' }] }])
		expect(hasWorkingRow(data)).toBe(true)
	})

	it('is false with no working rows, an empty working list, or no data yet', () => {
		expect(hasWorkingRow(pages([{}, { working: [] }]))).toBe(false)
		expect(hasWorkingRow(undefined)).toBe(false)
	})

	it('polls about every 15 seconds, like the footer count', () => {
		expect(WORKING_POLL_MS).toBe(15_000)
	})
})
