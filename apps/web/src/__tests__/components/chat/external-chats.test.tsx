import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

vi.mock('@/lib/auth', () => ({ getStoredActor: () => ({ id: 'me', name: 'Me', type: 'human' }) }))

vi.mock('@/lib/api', () => ({
	api: {
		conversations: {
			get: vi.fn(),
			list: vi.fn(),
			replyThreads: vi.fn().mockResolvedValue({ threads: [] }),
		},
	},
}))

import { ExternalChatList, ExternalPill } from '@/components/chat/external-chats'
import { EXTERNAL_NOTICE_COPY, ExternalNotice } from '@/components/chat/external-notice'
import { api } from '@/lib/api'

function chat(over: Record<string, unknown>) {
	return {
		id: 'c1',
		workspaceId: 'ws-1',
		title: 'Acme Books',
		createdBy: 'a1',
		lastMessageAt: null,
		createdAt: null,
		updatedAt: null,
		pinned: false,
		archived: false,
		unread_count: 0,
		snippet: null,
		snippet_actor_id: null,
		snippet_actor_name: null,
		participants: [],
		working_actor_ids: [],
		external: 'team',
		...over,
	}
}

describe('External pill', () => {
	beforeEach(() => {
		vi.mocked(api.conversations.list).mockReset()
	})

	it('is not there when the person has no support chat', async () => {
		vi.mocked(api.conversations.list).mockResolvedValue({ conversations: [], has_more: false })
		render(<ExternalPill workspaceId="ws-1" active={false} onToggle={() => {}} />, {
			wrapper: TestWrapper,
		})
		await waitFor(() => expect(api.conversations.list).toHaveBeenCalled())
		expect(screen.queryByTestId('external-pill')).not.toBeInTheDocument()
	})

	it('shows a dot, not a count, when a support chat is unread, and asks for the external list', async () => {
		vi.mocked(api.conversations.list).mockResolvedValue({
			conversations: [chat({ unread_count: 2 })],
			has_more: false,
		} as never)
		const onToggle = vi.fn()
		const user = userEvent.setup()
		render(<ExternalPill workspaceId="ws-1" active={false} onToggle={onToggle} />, {
			wrapper: TestWrapper,
		})
		expect(await screen.findByTestId('external-unread-dot')).toBeInTheDocument()
		expect(screen.queryByText('2')).not.toBeInTheDocument()
		expect(vi.mocked(api.conversations.list).mock.calls[0]?.[1]).toMatchObject({ external: 'true' })
		await user.click(screen.getByTestId('external-pill'))
		expect(onToggle).toHaveBeenCalledOnce()
	})

	it('has no dot when everything is read, and ignores a chat the server did not mark external', async () => {
		vi.mocked(api.conversations.list).mockResolvedValue({
			conversations: [
				chat({ unread_count: 0 }),
				chat({ id: 'c2', external: null, unread_count: 3 }),
			],
			has_more: false,
		} as never)
		render(<ExternalPill workspaceId="ws-1" active={false} onToggle={() => {}} />, {
			wrapper: TestWrapper,
		})
		expect(await screen.findByTestId('external-pill')).toBeInTheDocument()
		expect(screen.queryByTestId('external-unread-dot')).not.toBeInTheDocument()
	})

	it('lists only the support chats under the pill', async () => {
		vi.mocked(api.conversations.list).mockResolvedValue({
			conversations: [
				chat({ title: 'Acme Books' }),
				chat({ id: 'c2', title: 'Other', external: null }),
			],
			has_more: false,
		} as never)
		render(<ExternalChatList workspaceId="ws-1" />, { wrapper: TestWrapper })
		expect(await screen.findByText('Acme Books')).toBeInTheDocument()
		expect(screen.queryByText('Other')).not.toBeInTheDocument()
	})
})

describe('ExternalNotice', () => {
	beforeEach(() => {
		vi.mocked(api.conversations.get).mockReset()
	})

	it('shows the fixed line on the customer copy only', async () => {
		vi.mocked(api.conversations.get).mockResolvedValue({ id: 'c1', external: 'customer' } as never)
		render(<ExternalNotice workspaceId="ws-1" conversationId="c1" />, { wrapper: TestWrapper })
		expect(await screen.findByText(EXTERNAL_NOTICE_COPY)).toBeInTheDocument()
	})

	it('shows nothing on our copy or on any other chat', async () => {
		vi.mocked(api.conversations.get).mockResolvedValue({ id: 'c1', external: 'team' } as never)
		const { rerender } = render(<ExternalNotice workspaceId="ws-1" conversationId="c1" />, {
			wrapper: TestWrapper,
		})
		await waitFor(() => expect(api.conversations.get).toHaveBeenCalled())
		expect(screen.queryByTestId('external-notice')).not.toBeInTheDocument()

		vi.mocked(api.conversations.get).mockResolvedValue({ id: 'c2', external: null } as never)
		rerender(<ExternalNotice workspaceId="ws-1" conversationId="c2" />)
		await waitFor(() => expect(api.conversations.get).toHaveBeenCalledTimes(2))
		expect(screen.queryByTestId('external-notice')).not.toBeInTheDocument()
	})
})
