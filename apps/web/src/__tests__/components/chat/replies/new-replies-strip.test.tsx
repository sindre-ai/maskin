import type { MessageResponse, ReplyThreadListItem } from '@/lib/api'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../../setup'

vi.mock('@/lib/api', () => ({
	api: { conversations: { replyThreads: vi.fn(), markThreadRead: vi.fn() } },
}))
vi.mock('@/lib/analytics', () => ({ trackEvent: vi.fn() }))

import { NewRepliesStrip } from '@/components/chat/replies/new-replies-strip'
import { api } from '@/lib/api'

function message(id: number, overrides: Partial<MessageResponse> = {}): MessageResponse {
	return {
		id,
		conversationId: 'conv-1',
		actorId: 'agent-1',
		actorName: 'Developer',
		actorType: 'agent',
		kind: 'message',
		content: `message ${id}`,
		metadata: null,
		editedAt: null,
		sessionId: null,
		createdAt: new Date(2026, 0, 1, 0, 0, id).toISOString(),
		...overrides,
	}
}

function item(rootId: number, unreadCount: number): ReplyThreadListItem {
	return {
		conversationId: 'conv-1',
		conversationTitle: 'Billing retries',
		root: message(rootId),
		thread: {
			replyCount: 2,
			lastReplyId: rootId + 5,
			lastReplyAt: null,
			unreadCount,
			participants: [],
		},
		lastReply: message(rootId + 5),
	}
}

function renderStrip(onOpenThread = vi.fn()) {
	render(
		<NewRepliesStrip workspaceId="ws-1" conversationId="conv-1" onOpenThread={onOpenThread} />,
		{
			wrapper: TestWrapper,
		},
	)
	return onOpenThread
}

describe('NewRepliesStrip', () => {
	beforeEach(() => {
		vi.mocked(api.conversations.replyThreads).mockReset()
		vi.mocked(api.conversations.markThreadRead).mockReset()
		vi.mocked(api.conversations.markThreadRead).mockResolvedValue({ last_read_message_id: 1 })
	})

	it('says how many threads have news', async () => {
		vi.mocked(api.conversations.replyThreads).mockResolvedValue({
			threads: [item(10, 2), item(20, 1), item(30, 0)],
		})
		renderStrip()
		expect(await screen.findByText('2 threads with new replies')).toBeInTheDocument()
	})

	it('says "1 thread" for one', async () => {
		vi.mocked(api.conversations.replyThreads).mockResolvedValue({ threads: [item(10, 1)] })
		renderStrip()
		expect(await screen.findByText('1 thread with new replies')).toBeInTheDocument()
	})

	it('shows nothing when every thread is read', async () => {
		vi.mocked(api.conversations.replyThreads).mockResolvedValue({ threads: [item(10, 0)] })
		renderStrip()
		await waitFor(() => expect(api.conversations.replyThreads).toHaveBeenCalled())
		await waitFor(() =>
			expect(screen.queryByTestId('new-replies-strip-loading')).not.toBeInTheDocument(),
		)
		expect(screen.queryByTestId('new-replies-strip')).not.toBeInTheDocument()
	})

	it('shows nothing at first, then a placeholder once loading takes a while', () => {
		vi.useFakeTimers()
		try {
			vi.mocked(api.conversations.replyThreads).mockReturnValue(new Promise(() => {}))
			renderStrip()
			expect(screen.queryByTestId('new-replies-strip-loading')).not.toBeInTheDocument()
			act(() => {
				vi.advanceTimersByTime(299)
			})
			expect(screen.queryByTestId('new-replies-strip-loading')).not.toBeInTheDocument()
			act(() => {
				vi.advanceTimersByTime(1)
			})
			expect(screen.getByTestId('new-replies-strip-loading')).toBeInTheDocument()
		} finally {
			vi.useRealTimers()
		}
	})

	it('says it could not load, with Retry', async () => {
		vi.mocked(api.conversations.replyThreads).mockRejectedValue(new Error('boom'))
		renderStrip()
		expect(await screen.findByText("Couldn't load threads.")).toBeInTheDocument()
		vi.mocked(api.conversations.replyThreads).mockResolvedValue({ threads: [item(10, 1)] })
		await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
		expect(await screen.findByText('1 thread with new replies')).toBeInTheDocument()
	})

	it('Next opens the oldest unread thread when its chip is not in the chat, then the next one', async () => {
		vi.mocked(api.conversations.replyThreads).mockResolvedValue({
			threads: [item(30, 1), item(10, 2)],
		})
		const onOpenThread = renderStrip()
		const next = await screen.findByRole('button', { name: 'Next thread with new replies' })
		await userEvent.click(next)
		await userEvent.click(next)
		expect(onOpenThread.mock.calls.map(([id]) => id)).toEqual([10, 30])
	})

	it('Next scrolls to the chip and focuses it when the chip is in the chat', async () => {
		const scrollIntoView = vi.fn()
		Element.prototype.scrollIntoView = scrollIntoView
		vi.mocked(api.conversations.replyThreads).mockResolvedValue({ threads: [item(10, 1)] })
		render(
			<>
				<div data-message-id="10">
					<button type="button" data-thread-pill="">
						chip
					</button>
				</div>
				<NewRepliesStrip workspaceId="ws-1" conversationId="conv-1" onOpenThread={vi.fn()} />
			</>,
			{ wrapper: TestWrapper },
		)
		await userEvent.click(
			await screen.findByRole('button', { name: 'Next thread with new replies' }),
		)
		expect(scrollIntoView).toHaveBeenCalled()
		expect(screen.getByRole('button', { name: 'chip' })).toHaveFocus()
	})

	it('Mark all read marks every unread thread up to its newest reply', async () => {
		vi.mocked(api.conversations.replyThreads).mockResolvedValue({
			threads: [item(10, 2), item(20, 1), item(30, 0)],
		})
		renderStrip()
		await userEvent.click(await screen.findByRole('button', { name: 'Mark all read' }))
		await waitFor(() => expect(api.conversations.markThreadRead).toHaveBeenCalledTimes(2))
		expect(
			vi
				.mocked(api.conversations.markThreadRead)
				.mock.calls.map(([, , rootId, last]) => [rootId, last]),
		).toEqual([
			[10, 15],
			[20, 25],
		])
	})
})
