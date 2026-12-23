import { ChatSearchBar } from '@/components/chat/chat-search-bar'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { MessageResponse } from '@/lib/api'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

const hook = vi.hoisted(() => ({ pages: [] as unknown[] }))

vi.mock('@/hooks/use-conversation', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/hooks/use-conversation')>()),
	useConversationMessages: () => ({
		data: { pages: hook.pages, pageParams: [] },
		hasNextPage: false,
		isFetchingNextPage: false,
		fetchNextPage: vi.fn(),
	}),
}))

function message(id: number, content: string): MessageResponse {
	return {
		id,
		conversationId: 'c1',
		actorId: 'a1',
		kind: 'message',
		content,
		deletedAt: null,
		threadRootId: null,
	} as unknown as MessageResponse
}

describe('ChatSearchBar', () => {
	it('jumps once a match shows up after older pages load, not only at the first keystroke', async () => {
		const user = userEvent.setup()
		const onJump = vi.fn()
		// Only the newest page is loaded and the word is not in it.
		hook.pages = [{ messages: [message(9, 'latest news')], has_more: true }]
		const bar = () => (
			<TooltipProvider>
				<ChatSearchBar workspaceId="ws-1" conversationId="c1" onJump={onJump} onClose={vi.fn()} />
			</TooltipProvider>
		)
		const { rerender } = render(bar())
		await user.type(screen.getByLabelText('Search in this chat'), 'zebra')
		expect(onJump).not.toHaveBeenCalled()

		// The older page arrives with the match in it.
		hook.pages = [
			{ messages: [message(9, 'latest news')], has_more: true },
			{ messages: [message(1, 'the zebra decision')], has_more: false },
		]
		rerender(bar())
		await waitFor(() => expect(onJump).toHaveBeenCalledWith(1))
		expect(onJump).toHaveBeenCalledTimes(1)
	})
})
