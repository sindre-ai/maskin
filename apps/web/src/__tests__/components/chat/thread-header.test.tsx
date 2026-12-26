import { TooltipProvider } from '@/components/ui/tooltip'
import type { ConversationDetailResponse, MessageResponse, MessagesListResponse } from '@/lib/api'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
	mockNavigate,
	mockToastSuccess,
	mockToastError,
	mockTrackNav,
	mockUpdateMe,
	mockUseConversation,
	mockUseConversationMessages,
	mockUseLoop,
	mockUseActors,
	mockUseActiveSessions,
} = vi.hoisted(() => ({
	mockNavigate: vi.fn(),
	mockToastSuccess: vi.fn(),
	mockToastError: vi.fn(),
	mockTrackNav: vi.fn(),
	mockUpdateMe: vi.fn(),
	mockUseConversation: vi.fn(),
	mockUseConversationMessages: vi.fn(),
	mockUseLoop: vi.fn(),
	mockUseActors: vi.fn(),
	mockUseActiveSessions: vi.fn(),
}))

vi.mock('@tanstack/react-router', () => ({
	useNavigate: () => mockNavigate,
	useSearch: () => ({ wide: undefined }),
	Link: ({ children, to }: { children: ReactNode; to?: string }) =>
		React.createElement('a', { href: to }, children),
}))

vi.mock('@/hooks/use-mobile', () => ({
	useIsMobile: () => false,
	useIsTouchViewport: () => false,
}))

vi.mock('sonner', () => ({
	toast: { success: mockToastSuccess, error: mockToastError },
}))

vi.mock('@/lib/analytics', () => ({
	trackNavItemClicked: mockTrackNav,
}))

vi.mock('@/lib/auth', () => ({
	getStoredActor: () => ({ id: 'me', name: 'Me', type: 'human' }),
}))

vi.mock('@/hooks/use-conversations', () => ({
	useUpdateConversationMe: () => ({ mutate: mockUpdateMe }),
	useUpdateConversation: () => ({ mutate: vi.fn() }),
}))

vi.mock('@/hooks/use-conversation', async () => {
	const actual = await vi.importActual<typeof import('@/hooks/use-conversation')>(
		'@/hooks/use-conversation',
	)
	return {
		...actual,
		useConversation: (...args: unknown[]) => mockUseConversation(...args),
		useConversationMessages: (...args: unknown[]) => mockUseConversationMessages(...args),
	}
})

vi.mock('@/hooks/use-sessions', async () => ({
	...(await vi.importActual<typeof import('@/hooks/use-sessions')>('@/hooks/use-sessions')),
	useActiveSessionsForConversation: (...args: unknown[]) => mockUseActiveSessions(...args),
}))

vi.mock('@/hooks/use-actors', () => ({
	useActors: (...args: unknown[]) => mockUseActors(...args),
}))

// The dialog only matters once it opens; the header suite just needs the trigger.
vi.mock('@/components/agents/voice-call-dialog', () => ({
	VoiceCallDialog: () => null,
}))

vi.mock('@/hooks/use-loops', () => ({
	useLoop: (...args: unknown[]) => mockUseLoop(...args),
}))

// ParticipantsPopover reaches for router search that isn't set up here — this
// suite doesn't exercise it, so stub it to just render its children.
vi.mock('@/components/chat/participants-popover', () => ({
	ParticipantsPopover: ({ children }: { children: ReactNode }) =>
		React.createElement('div', { 'data-testid': 'participants-popover' }, children),
}))

import { ThreadHeader } from '@/components/chat/thread-header'

function buildConversation(
	overrides: Partial<ConversationDetailResponse> = {},
): ConversationDetailResponse {
	return {
		id: 'conv-1',
		workspaceId: 'ws-1',
		title: 'Billing retries',
		createdBy: 'me',
		lastMessageAt: new Date().toISOString(),
		createdAt: new Date().toISOString(),
		updatedAt: null,
		pinned: false,
		archived: false,
		last_read_message_id: null,
		participants: [
			{ actorId: 'me', actorName: 'Me', actorType: 'human', joinedAt: null, addedBy: null },
			{
				actorId: 'agent-1',
				actorName: 'Billing Agent',
				actorType: 'agent',
				joinedAt: null,
				addedBy: null,
			},
		],
		...overrides,
	}
}

function buildMessage(overrides: Partial<MessageResponse> = {}): MessageResponse {
	return {
		id: 1,
		conversationId: 'conv-1',
		actorId: 'me',
		actorName: 'Me',
		actorType: 'human',
		kind: 'message',
		content: 'Hello',
		metadata: null,
		sessionId: null,
		createdAt: new Date().toISOString(),
		editedAt: null,
		...overrides,
	}
}

// The hook flattens with `.reverse()` — reverse the input once so the fixture
// reads oldest → newest and the transcript preserves that order.
function messagesPages(messages: MessageResponse[]): { pages: MessagesListResponse[] } {
	return { pages: [{ messages: [...messages].reverse(), has_more: false }] }
}

// Only `id` and `name` are read by ThreadHeader; the rest of LoopSummary is
// irrelevant to these assertions, so cast the light-weight shape.
function buildLoop(overrides: { id?: string; name?: string } = {}) {
	return { id: overrides.id ?? 'loop-1', name: overrides.name ?? 'Growth flow' }
}

function TestWrapper({ children }: { children: ReactNode }) {
	const [queryClient] = React.useState(
		() =>
			new QueryClient({
				defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
			}),
	)
	return React.createElement(
		QueryClientProvider,
		{ client: queryClient },
		React.createElement(TooltipProvider, null, children),
	)
}

function renderHeader(producedProps: Partial<React.ComponentProps<typeof ThreadHeader>> = {}) {
	return render(<ThreadHeader workspaceId="ws-1" conversationId="conv-1" {...producedProps} />, {
		wrapper: TestWrapper,
	})
}

describe('ThreadHeader — v4 actions', () => {
	beforeEach(() => {
		mockNavigate.mockReset()
		mockToastSuccess.mockReset()
		mockToastError.mockReset()
		mockTrackNav.mockReset()
		mockUpdateMe.mockReset()
		mockUseConversation.mockReset()
		mockUseConversationMessages.mockReset()
		mockUseLoop.mockReset()
		mockUseLoop.mockReturnValue({ data: undefined })
		mockUseActors.mockReset()
		mockUseActors.mockReturnValue({ data: [] })
		mockUseActiveSessions.mockReset()
		mockUseActiveSessions.mockReturnValue({ data: [] })
		mockUseConversationMessages.mockReturnValue({ data: messagesPages([]) })
	})

	describe('Status', () => {
		it('shows people only, with no status word, while an agent is running', () => {
			mockUseConversation.mockReturnValue({ data: buildConversation() })
			mockUseActiveSessions.mockReturnValue({
				data: [{ id: 's1', actorId: 'agent-1', status: 'running' }],
			})
			renderHeader()
			expect(screen.queryByText('Waiting for you')).not.toBeInTheDocument()
			expect(screen.queryByText(/working/)).not.toBeInTheDocument()
		})
	})

	describe('Loop chip', () => {
		it('renders no chip when the conversation has no loop_id', () => {
			mockUseConversation.mockReturnValue({ data: buildConversation() })
			renderHeader()
			expect(screen.queryByRole('button', { name: /^Flow:/ })).not.toBeInTheDocument()
		})

		it('renders and links to the loop when loop_id is set', async () => {
			mockUseConversation.mockReturnValue({
				data: buildConversation({ loop_id: 'loop-1' }),
			})
			mockUseLoop.mockReturnValue({ data: buildLoop({ id: 'loop-1', name: 'Growth flow' }) })
			renderHeader()

			const chip = screen.getByRole('button', { name: 'Flow: Growth flow' })
			expect(chip).toHaveTextContent('Growth flow')

			await userEvent.click(chip)
			expect(mockTrackNav).toHaveBeenCalledWith({ item_key: 'loop_chip', source: 'top-nav' })
			expect(mockNavigate).toHaveBeenCalledWith(
				expect.objectContaining({
					to: '/$workspaceId/loops/$loopId',
					params: { workspaceId: 'ws-1', loopId: 'loop-1' },
				}),
			)
		})

		it('truncates the loop name past 24 characters', () => {
			mockUseConversation.mockReturnValue({
				data: buildConversation({ loop_id: 'loop-1' }),
			})
			const longName = 'A very long flow name that exceeds twenty four chars'
			mockUseLoop.mockReturnValue({ data: buildLoop({ id: 'loop-1', name: longName }) })
			renderHeader()

			const chip = screen.getByRole('button', { name: `Flow: ${longName}` })
			expect((chip.textContent ?? '').length).toBeLessThanOrEqual(24)
			expect(chip.textContent).toMatch(/…$/)
		})
	})

	describe('Copy whole conversation', () => {
		it('copies user + agent messages and toasts the count', async () => {
			mockUseConversation.mockReturnValue({ data: buildConversation() })
			mockUseConversationMessages.mockReturnValue({
				data: messagesPages([
					buildMessage({ id: 1, content: 'Hey', actorName: 'Me', actorType: 'human' }),
					buildMessage({
						id: 2,
						content: 'Working on it',
						actorName: 'Billing Agent',
						actorType: 'agent',
					}),
					// System rows (resume banner / activity) must not count.
					buildMessage({ id: 3, content: 'system note', kind: 'system' }),
				]),
			})
			const writeText = vi.fn().mockResolvedValue(undefined)
			Object.defineProperty(navigator, 'clipboard', {
				value: { writeText },
				configurable: true,
			})
			renderHeader()

			await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
			await userEvent.click(
				await screen.findByRole('menuitem', { name: 'Copy whole conversation' }),
			)

			await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
			const copied = writeText.mock.calls[0][0] as string
			expect(copied).toContain('Me: Hey')
			expect(copied).toContain('Billing Agent: Working on it')
			expect(copied).not.toContain('system note')

			expect(mockTrackNav).toHaveBeenCalledWith({
				item_key: 'copy_conversation',
				source: 'top-nav',
			})
			await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('Copied 2 messages'))
		})
	})

	describe('Copy link', () => {
		it('copies the chat URL and toasts the same confirmation as the participants popover', async () => {
			mockUseConversation.mockReturnValue({ data: buildConversation() })
			const writeText = vi.fn().mockResolvedValue(undefined)
			Object.defineProperty(navigator, 'clipboard', {
				value: { writeText },
				configurable: true,
			})
			renderHeader()

			await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
			await userEvent.click(await screen.findByRole('menuitem', { name: 'Copy link' }))

			await waitFor(() => expect(writeText).toHaveBeenCalledWith(window.location.href))
			await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('Link copied'))
		})

		it('toasts an error when the clipboard write fails', async () => {
			mockUseConversation.mockReturnValue({ data: buildConversation() })
			Object.defineProperty(navigator, 'clipboard', {
				value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
				configurable: true,
			})
			renderHeader()

			await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
			await userEvent.click(await screen.findByRole('menuitem', { name: 'Copy link' }))

			await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('Could not copy link'))
		})
	})

	describe('Mark unread', () => {
		it('resets the read cursor via mark_unread, toasts and fires analytics', async () => {
			mockUseConversation.mockReturnValue({ data: buildConversation() })
			renderHeader()

			await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
			await userEvent.click(await screen.findByRole('menuitem', { name: 'Mark unread' }))

			expect(mockUpdateMe).toHaveBeenCalledWith(
				{ id: 'conv-1', data: { mark_unread: true } },
				expect.objectContaining({ onSuccess: expect.any(Function) }),
			)
			expect(mockTrackNav).toHaveBeenCalledWith({ item_key: 'mark_unread', source: 'top-nav' })

			const [, options] = mockUpdateMe.mock.calls[0] as [unknown, { onSuccess: () => void }]
			options.onSuccess()
			expect(mockToastSuccess).toHaveBeenCalledWith('Marked unread')
		})
	})

	// Search opens a bar under the header, and its field focuses itself on mount. A menu that is
	// still leaving the page takes focus back to itself, so the bar must mount after the menu
	// has closed: opening it on the item's select put the field up first and left focus on the
	// page body, and the first typed words went nowhere.
	describe('Search in chat', () => {
		it('opens the bar only once the menu has closed', async () => {
			mockUseConversation.mockReturnValue({ data: buildConversation() })
			let menuUpWhenOpened: boolean | null = null
			const onSearch = vi.fn(() => {
				menuUpWhenOpened = document.querySelector('[role="menu"]') !== null
			})
			renderHeader({ onSearch })

			await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
			await userEvent.click(await screen.findByRole('menuitem', { name: 'Search in chat' }))

			await waitFor(() => expect(onSearch).toHaveBeenCalledTimes(1))
			expect(menuUpWhenOpened).toBe(false)
		})

		it('leaves the bar closed when the menu is closed any other way', async () => {
			mockUseConversation.mockReturnValue({ data: buildConversation() })
			const onSearch = vi.fn()
			renderHeader({ onSearch })

			await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
			await userEvent.click(await screen.findByRole('menuitem', { name: 'Mark unread' }))

			await waitFor(() => expect(mockUpdateMe).toHaveBeenCalled())
			expect(onSearch).not.toHaveBeenCalled()
		})
	})

	describe('Rename conversation', () => {
		async function startRename() {
			mockUseConversation.mockReturnValue({ data: buildConversation() })
			renderHeader()
			await userEvent.click(screen.getByRole('button', { name: /^Rename conversation:/ }))
			return screen.getByRole('textbox', { name: 'Conversation title' })
		}

		it('returns focus to the title button on Enter', async () => {
			const input = await startRename()
			await userEvent.type(input, ' two{Enter}')
			expect(screen.queryByRole('textbox', { name: 'Conversation title' })).not.toBeInTheDocument()
			expect(screen.getByRole('button', { name: /^Rename conversation:/ })).toHaveFocus()
		})

		it('returns focus to the title button on Escape', async () => {
			const input = await startRename()
			await userEvent.type(input, 'x{Escape}')
			expect(screen.getByRole('button', { name: /^Rename conversation:/ })).toHaveFocus()
		})

		it('keeps editing on the Enter that confirms an IME candidate', async () => {
			const input = await startRename()
			fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
			expect(screen.getByRole('textbox', { name: 'Conversation title' })).toBeInTheDocument()
		})
	})

	// The Overview toggle is the single entry point to the right rail's Threads
	// and Produced tabs. It mounts only when the route passes a handler (either
	// tab's flag is on), carries aria-pressed for open/closed, and pulses a dot
	// while something has changed since the pane was last open.
	describe('Overview toggle', () => {
		function setup() {
			mockUseConversation.mockReturnValue({ data: buildConversation() })
			mockUseConversationMessages.mockReturnValue({ data: messagesPages([]) })
			mockUseLoop.mockReturnValue({ data: null })
		}

		it('renders the toggle when the route passes a handler', () => {
			setup()
			renderHeader({ overviewOpen: false, onToggleOverview: vi.fn() })
			const toggle = screen.getByRole('button', { name: /Open Overview/i })
			expect(toggle).toHaveAttribute('aria-pressed', 'false')
			expect(screen.queryByRole('status', { name: 'New activity' })).not.toBeInTheDocument()
		})

		it('does not render the toggle without a handler', () => {
			setup()
			renderHeader({})
			expect(screen.queryByRole('button', { name: /Overview/i })).not.toBeInTheDocument()
		})

		it('shows how many threads have news as a count on the toggle', () => {
			setup()
			renderHeader({ onToggleOverview: vi.fn(), unreadThreadCount: 2 })
			expect(screen.getByTestId('threads-unread-count')).toHaveTextContent('2')
			expect(
				screen.getByRole('button', { name: 'Threads, 2 with new replies' }),
			).toBeInTheDocument()
		})

		it('caps the count at 9+', () => {
			setup()
			renderHeader({ onToggleOverview: vi.fn(), unreadThreadCount: 12 })
			expect(screen.getByTestId('threads-unread-count')).toHaveTextContent('9+')
		})

		it('shows no count when every thread is read', () => {
			setup()
			renderHeader({ onToggleOverview: vi.fn(), unreadThreadCount: 0 })
			expect(screen.queryByTestId('threads-unread-count')).not.toBeInTheDocument()
		})

		it('shows the new-activity dot when overviewHasNew', () => {
			setup()
			renderHeader({ onToggleOverview: vi.fn(), overviewHasNew: true })
			expect(screen.getByRole('status', { name: 'New activity' })).toBeInTheDocument()
		})

		it('calls onToggleOverview when clicked and flips aria-pressed', async () => {
			const user = userEvent.setup()
			const onToggle = vi.fn()
			setup()
			const { rerender } = renderHeader({ overviewOpen: false, onToggleOverview: onToggle })
			await user.click(screen.getByRole('button', { name: /Open Overview/i }))
			expect(onToggle).toHaveBeenCalledOnce()
			rerender(
				<ThreadHeader
					workspaceId="ws-1"
					conversationId="conv-1"
					overviewOpen={true}
					onToggleOverview={onToggle}
				/>,
			)
			await waitFor(() =>
				expect(screen.getByRole('button', { name: /Close Overview/i })).toHaveAttribute(
					'aria-pressed',
					'true',
				),
			)
		})
	})
})

describe('ThreadHeader — Call button', () => {
	const agentParticipant = (actorId: string, actorName: string) => ({
		actorId,
		actorName,
		actorType: 'agent' as const,
		joinedAt: null,
		addedBy: null,
	})

	beforeEach(() => {
		mockUseLoop.mockReturnValue({ data: undefined })
		mockUseConversationMessages.mockReturnValue({ data: messagesPages([]) })
	})

	it('mounts when the thread has exactly one agent participant', () => {
		mockUseConversation.mockReturnValue({ data: buildConversation() })
		renderHeader()
		expect(screen.getByRole('button', { name: 'Call Billing Agent' })).toBeInTheDocument()
	})

	it('does not mount with two agents (multi-agent calls are v2)', () => {
		mockUseConversation.mockReturnValue({
			data: buildConversation({
				participants: [
					...buildConversation().participants,
					agentParticipant('agent-2', 'Sales Coach'),
				],
			}),
		})
		renderHeader()
		expect(screen.queryByRole('button', { name: /^Call / })).not.toBeInTheDocument()
	})
})
