import type { ConversationListItemResponse } from '@/lib/api'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../../setup'

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../../mocks/router')
	return mockTanStackRouter()
})

vi.mock('@/lib/auth', () => ({ getStoredActor: () => ({ id: 'me', name: 'Me', type: 'human' }) }))

vi.mock('@/lib/api', () => ({
	api: {
		conversations: {
			list: vi.fn(),
			replyThreads: vi.fn(),
			messages: vi.fn(),
			updateMe: vi.fn(),
			retryMessage: vi.fn(),
			remove: vi.fn(),
			removeParticipant: vi.fn(),
		},
		search: { query: vi.fn() },
	},
}))

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

const { trackOpened } = vi.hoisted(() => ({ trackOpened: vi.fn() }))
vi.mock('@/lib/analytics', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/analytics')>()),
	trackChatOpenedFromList: trackOpened,
}))

import { ChatListV2 } from '@/components/chat/list-v2/chat-list'
import { api } from '@/lib/api'

function chat(overrides: Partial<ConversationListItemResponse> = {}): ConversationListItemResponse {
	return {
		id: 'c1',
		workspaceId: 'ws-1',
		title: 'Billing retries',
		createdBy: 'me',
		lastMessageAt: new Date().toISOString(),
		createdAt: new Date().toISOString(),
		updatedAt: null,
		pinned: false,
		archived: false,
		unread_count: 0,
		snippet: 'Still open on three accounts.',
		snippet_actor_id: null,
		snippet_actor_name: null,
		working_actor_ids: [],
		participants: [
			{ actorId: 'me', actorName: 'Me', actorType: 'human', joinedAt: null, addedBy: null },
			{ actorId: 'a1', actorName: 'Forge', actorType: 'agent', joinedAt: null, addedBy: null },
		],
		...overrides,
	}
}

/** The default list answers priority and recent; the Later fetch asks for later=true. */
function mockList({
	priority = [],
	recent = [],
	later = [],
}: {
	priority?: ConversationListItemResponse[]
	recent?: ConversationListItemResponse[]
	later?: ConversationListItemResponse[]
}) {
	vi.mocked(api.conversations.list).mockImplementation(async (_ws, params) => {
		if (params?.later === 'true') return { conversations: later, has_more: false }
		if (params?.scope === 'priority') return { conversations: priority, has_more: false }
		return { conversations: recent, has_more: false }
	})
}

function renderList(props: Partial<React.ComponentProps<typeof ChatListV2>> = {}) {
	return render(
		<ChatListV2
			workspaceId="ws-1"
			pill="all"
			onPillChange={vi.fn()}
			groupBy="date"
			query=""
			{...props}
		/>,
		{ wrapper: TestWrapper },
	)
}

describe('ChatListV2', () => {
	beforeEach(() => {
		vi.mocked(api.conversations.list).mockReset()
		vi.mocked(api.conversations.replyThreads).mockReset()
		vi.mocked(api.conversations.replyThreads).mockResolvedValue({ threads: [] } as never)
		trackOpened.mockReset()
		vi.mocked(api.conversations.remove).mockReset()
		vi.mocked(api.conversations.removeParticipant).mockReset()
	})

	it('groups by day with no counts in the headings', async () => {
		mockList({ recent: [chat({ id: 'a' }), chat({ id: 'b', title: 'Second' })] })
		renderList()
		expect(await screen.findByRole('heading', { name: 'Today' })).toBeInTheDocument()
		expect(screen.getByRole('heading', { name: 'Today' }).textContent).toBe('Today')
	})

	it('shows the five skeleton rows and pills without counts while loading', () => {
		vi.mocked(api.conversations.list).mockReturnValue(new Promise(() => {}))
		renderList()
		expect(screen.getByLabelText('Loading chats').children).toHaveLength(5)
		expect(screen.getByRole('button', { name: 'Unread' }).textContent).toBe('Unread')
		expect(screen.queryByRole('button', { name: /Needs you/ })).not.toBeInTheDocument()
	})

	it('counts the inactive pills and has no Needs you pill', async () => {
		mockList({
			priority: [
				chat({ id: 'ask', needs_you: true }),
				chat({ id: 'stopped', error: { reason: 'other', last_person_message_id: 1 } }),
			],
			recent: [chat({ id: 'new', unread_count: 1 }), chat({ id: 'quiet' })],
			later: [chat({ id: 'l', later: true })],
		})
		renderList()
		await screen.findByRole('heading', { name: 'Today' })
		expect(screen.queryByRole('button', { name: /Needs you/ })).not.toBeInTheDocument()
		expect(screen.getByRole('button', { name: /Unread/ }).textContent).toBe('Unread1')
		// The row's own Later button shares the name; only the pills carry aria-pressed.
		expect(screen.getByRole('button', { name: /Later/, pressed: false }).textContent).toBe('Later1')
		expect(screen.getByRole('button', { name: 'All' }).textContent).toBe('All')
	})

	it('keeps a Later chat out of All and shows it under Later', async () => {
		mockList({
			recent: [
				chat({ id: 'a', title: 'Visible' }),
				chat({ id: 'l', title: 'Parked', later: true }),
			],
			later: [chat({ id: 'l', title: 'Parked', later: true })],
		})
		const { unmount } = renderList()
		expect(await screen.findByText('Visible')).toBeInTheDocument()
		expect(screen.queryByText('Parked')).not.toBeInTheDocument()
		unmount()
		renderList({ pill: 'later' })
		expect(await screen.findByText('Parked')).toBeInTheDocument()
		expect(screen.queryByText('Visible')).not.toBeInTheDocument()
	})

	it('lists only direct chats under Direct and counts them on the pill', async () => {
		mockList({
			recent: [
				chat({ id: 'dm', snippet: 'Direct preview', directPairKey: 'a1:me' }),
				chat({ id: 'topic', title: 'Billing topic', subjectType: 'object', subjectId: 'bet-1' }),
			],
		})
		const { unmount } = renderList()
		await screen.findByRole('heading', { name: 'Today' })
		expect(screen.getByRole('button', { name: /Direct/, pressed: false }).textContent).toBe(
			'Direct1',
		)
		unmount()
		renderList({ pill: 'direct' })
		expect(await screen.findByText('Direct preview')).toBeInTheDocument()
		expect(screen.queryByText('Billing topic')).not.toBeInTheDocument()
	})

	it('asks the server for the selected types and teams on every fetch', async () => {
		mockList({ recent: [chat({ id: 'a' })] })
		renderList({ types: ['direct', 'group'], teams: ['growth', 'tech'] })
		await screen.findByRole('heading', { name: 'Today' })
		const calls = vi.mocked(api.conversations.list).mock.calls
		const scoped = calls.filter(([, params]) => params?.scope)
		expect(scoped.length).toBeGreaterThan(0)
		for (const [, params] of scoped) {
			expect(params?.type).toBe('direct,group')
			expect(params?.team).toBe('growth,tech')
		}
	})

	it('names the filter in the empty state and clears it from View all chats', async () => {
		const user = userEvent.setup()
		const onClear = vi.fn()
		mockList({})
		renderList({ types: ['group'], teams: ['tech'], onClearDisplayFilters: onClear })
		expect(await screen.findByText('No group chats with the tech team')).toBeInTheDocument()
		await user.click(screen.getByRole('button', { name: 'View all chats →' }))
		expect(onClear).toHaveBeenCalledTimes(1)
	})

	it('groups by type with a count in each heading', async () => {
		mockList({
			recent: [
				chat({ id: 'a' }),
				chat({ id: 'b', subjectType: 'loop', subjectId: 'loop-1' }),
				chat({ id: 'c', subjectType: 'object', subjectId: 'bet-1' }),
			],
		})
		renderList({ groupBy: 'type' })
		expect(await screen.findByRole('heading', { name: 'Direct chats · 1' })).toBeInTheDocument()
		expect(screen.getByRole('heading', { name: 'Topic chats · 2' })).toBeInTheDocument()
		expect(screen.queryByRole('heading', { name: /Group chats/ })).not.toBeInTheDocument()
	})

	it.each([
		['all', 'No chats yet. Start one with an agent.'],
		['direct', 'No direct chats yet.'],
		['unread', 'You are all caught up.'],
		['working', 'No agent is working right now.'],
		['later', 'Nothing is on Later. Move a chat here to hide it until it gets a new message.'],
	] as const)('says "%s" is empty in the addendum words', async (pill, copy) => {
		mockList({})
		renderList({ pill })
		expect(await screen.findByText(copy)).toBeInTheDocument()
	})

	it('says the list did not load and retries from the button', async () => {
		const user = userEvent.setup()
		vi.mocked(api.conversations.list).mockRejectedValue(new Error('boom'))
		renderList()
		expect(await screen.findByText('Chats did not load.')).toBeInTheDocument()
		mockList({ recent: [chat({ title: 'Back again' })] })
		await user.click(screen.getByRole('button', { name: 'Try again' }))
		expect(await screen.findByText('Back again')).toBeInTheDocument()
	})

	it('reports the marker, filter and group_by when a row is opened', async () => {
		const user = userEvent.setup()
		mockList({
			priority: [chat({ id: 'stopped', error: { reason: 'other', last_person_message_id: 1 } })],
		})
		renderList({ groupBy: 'status' })
		await user.click(
			await screen.findByTestId('chat-row').then((row) => within(row).getByRole('link')),
		)
		await waitFor(() => expect(trackOpened).toHaveBeenCalled())
		expect(trackOpened).toHaveBeenCalledWith({
			source: 'list',
			section: 'earlier',
			position: 1,
			marker: 'error',
			filter: 'all',
			group_by: 'status',
		})
	})

	describe('select several: Delete and Leave', () => {
		const pickAll = async (user: ReturnType<typeof userEvent.setup>, titles: string[]) => {
			for (const t of titles)
				await user.click(await screen.findByRole('checkbox', { name: `Select ${t}` }))
		}

		it('deletes chats the person started, after a confirm', async () => {
			const user = userEvent.setup()
			vi.mocked(api.conversations.remove).mockResolvedValue(undefined)
			mockList({
				recent: [
					chat({ id: 'a', title: 'Mine one' }),
					chat({ id: 'b', title: 'Mine two', createdBy: 'me' }),
				],
			})
			renderList({ selecting: true, onSelectingChange: vi.fn() })
			await pickAll(user, ['Mine one', 'Mine two'])
			await user.click(screen.getByRole('button', { name: 'Delete' }))
			expect(api.conversations.remove).not.toHaveBeenCalled()
			expect(await screen.findByText('Delete 2 chats?')).toBeInTheDocument()
			await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
			await waitFor(() => expect(api.conversations.remove).toHaveBeenCalledTimes(2))
			expect(api.conversations.remove).toHaveBeenCalledWith('a', 'ws-1')
			expect(api.conversations.remove).toHaveBeenCalledWith('b', 'ws-1')
			expect(api.conversations.removeParticipant).not.toHaveBeenCalled()
		})

		it('offers Leave, not Delete, when a picked chat was started by someone else', async () => {
			const user = userEvent.setup()
			vi.mocked(api.conversations.removeParticipant).mockResolvedValue(undefined)
			mockList({
				recent: [
					chat({ id: 'a', title: 'Mine one' }),
					chat({ id: 'x', title: 'Theirs', createdBy: 'someone-else' }),
				],
			})
			renderList({ selecting: true, onSelectingChange: vi.fn() })
			await pickAll(user, ['Mine one', 'Theirs'])
			expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
			await user.click(screen.getByRole('button', { name: 'Leave' }))
			await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Leave' }))
			await waitFor(() => expect(api.conversations.removeParticipant).toHaveBeenCalledTimes(2))
			expect(api.conversations.removeParticipant).toHaveBeenCalledWith('x', 'me', 'ws-1')
			expect(api.conversations.remove).not.toHaveBeenCalled()
		})
	})
})
