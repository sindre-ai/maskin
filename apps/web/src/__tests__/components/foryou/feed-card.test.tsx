import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({
		data: [
			{ id: 'agent-1', name: 'Code Reviewer', type: 'agent' },
			{ id: 'human-1', name: 'Magnus', type: 'human' },
		],
	}),
	useActor: () => ({ data: undefined }),
}))

const mockUseEntityEvents = vi.fn(() => ({ data: undefined }))
const mockCreateComment = vi.fn(async (_input: unknown) => undefined)
vi.mock('@/hooks/use-events', () => ({
	useEntityEvents: (...args: unknown[]) => mockUseEntityEvents(...(args as [])),
	useCreateComment: () => ({ mutateAsync: mockCreateComment, isPending: false }),
}))

// The real composer pulls in uploads, drafts, the slash picker and dictation;
// the card only needs to render one with the right words and to hear what it sent.
vi.mock('@/components/chat/chat', () => ({
	Composer: ({
		placeholder,
		onSend,
	}: {
		placeholder: string
		onSend: (content: string) => Promise<void>
	}) => (
		<div data-testid="chat-composer" data-placeholder={placeholder}>
			<button type="button" onClick={() => onSend('Use the blue one')}>
				mock send
			</button>
		</div>
	),
}))

import { FeedCard } from '@/components/foryou/feed-card'
import type { LatestMention, LatestMentionDecision, UnreadItem } from '@/lib/api'
import { TestWrapper } from '../../setup'

function buildDecision(overrides: Partial<LatestMentionDecision> = {}): LatestMentionDecision {
	return {
		title: 'Merge the trigger settings rewrite?',
		summary:
			'A page 200 people use every day was rewritten, and no human has opened it. I have run the suite and the visual diff.',
		ask: 'This ships to every workspace at once, so I will not merge it alone.',
		options: [
			{
				label: 'Send back',
				consequences: ['Nothing ships this cycle', 'Costs another review round'],
			},
			{
				label: 'Merge now',
				recommended: true,
				consequences: ['Ships with tonight deploy', 'No rollback once migrations run'],
			},
		],
		...overrides,
	}
}

function buildMention(overrides: Partial<LatestMention> = {}): LatestMention {
	return {
		event_id: 42,
		actor_id: 'agent-1',
		created_at: new Date().toISOString(),
		content: 'Merge the trigger settings rewrite?',
		attention: 4,
		decision: buildDecision(),
		...overrides,
	}
}

function buildItem(overrides: Partial<UnreadItem> = {}): UnreadItem {
	return {
		entity_type: 'object',
		entity_id: 'task-1',
		unread_count: 2,
		mentioning_unread_count: 0,
		max_unread_attention: 4,
		latest_event_id: 42,
		latest_activity_at: new Date(Date.now() - 5 * 3_600_000).toISOString(),
		object: {
			id: 'task-1',
			workspaceId: 'ws-1',
			type: 'task',
			title: 'Trigger settings rewrite',
			content: 'A page people use every day was rewritten, and no human has opened it.',
			status: 'in_review',
			metadata: { decision_type: 'architecture' },
			driver: 'agent-1',
			activeSessionId: null,
			createdBy: 'actor-1',
			createdAt: null,
			updatedAt: null,
		},
		latest_mention: buildMention(),
		...overrides,
	}
}

// "Merge now" reaches real people here, so the agent marked it destructive: a send option.
const sendingItem = buildItem({
	latest_mention: buildMention({
		decision: buildDecision({
			options: [
				{ label: 'Hold', consequences: ['Nothing ships', 'Asks again next cycle'] },
				{
					label: 'Merge now',
					recommended: true,
					destructive: true,
					consequences: ['Ships with tonight deploy', 'No rollback once migrations run'],
				},
			],
		}),
	}),
})

function renderCard(overrides: Partial<React.ComponentProps<typeof FeedCard>> = {}) {
	const props: React.ComponentProps<typeof FeedCard> = {
		workspaceId: 'ws-1',
		item: buildItem(),
		expanded: true,
		decided: null,
		onDecide: vi.fn(),
		replied: false,
		onReplied: vi.fn(),
		onMarkRead: vi.fn(),
		...overrides,
	}
	return { props, ...render(<FeedCard {...props} />, { wrapper: TestWrapper }) }
}

describe('FeedCard — row state', () => {
	it('shows the ask on one line with its status, driver and age', async () => {
		const onToggleExpanded = vi.fn()
		const user = userEvent.setup()
		renderCard({ expanded: false, onToggleExpanded })

		expect(screen.getByText('Merge the trigger settings rewrite?')).toBeInTheDocument()
		expect(screen.getByLabelText('Status in review')).toBeInTheDocument()
		expect(screen.getByText('Code Reviewer')).toBeInTheDocument()
		// `RelativeTime` emits "5h"; the feed's uppercase is a CSS transform, so
		// the accessible text stays lowercase.
		const age = screen.getByText('5h')
		expect(age).toBeInTheDocument()
		expect(age.tagName).toBe('TIME')
		expect(age.className).toContain('tabular-nums')
		// The body only exists in the expanded state.
		expect(screen.queryByTestId('chat-composer')).not.toBeInTheDocument()

		await user.click(screen.getByText('Merge the trigger settings rewrite?'))
		expect(onToggleExpanded).toHaveBeenCalledTimes(1)
	})

	it('settles to a receipt of what was sent once the reader has answered', () => {
		renderCard({ expanded: false, replied: true, repliedText: 'Use the blue one' })
		const receipt = screen.getByTestId('reply-receipt')
		expect(receipt).toHaveTextContent('Use the blue one')
		expect(receipt).toHaveTextContent('Sent to Code Reviewer')
	})

	it('still says the reply went out when the words were lost to a remount', () => {
		renderCard({ expanded: false, replied: true })
		expect(screen.getByTestId('reply-receipt')).toHaveTextContent('Reply sent')
	})

	it('notes how long a card has been held', () => {
		renderCard({
			expanded: false,
			item: buildItem({
				latest_activity_at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
			}),
		})
		expect(screen.getByText('held 3 days')).toBeInTheDocument()
	})
})

describe('FeedCard — draft on the card', () => {
	const LONG = `Hej Hans,\n\n${'Jeg så at du opsagde faktureringen. '.repeat(12)}\n\nMvh Seb`

	it('shows the message the agent proposes to send, above the buttons', () => {
		renderCard({
			item: buildItem({
				latest_mention: buildMention({
					decision: buildDecision({
						draft: {
							label: 'Email to Hans',
							to: 'Hans Jensen, Netwerk',
							body: 'Hej Hans, må jeg ringe?',
						},
					}),
				}),
			}),
		})

		expect(screen.getByRole('region', { name: 'Email to Hans' })).toBeInTheDocument()
		expect(screen.getByText('To Hans Jensen, Netwerk')).toBeInTheDocument()
		expect(screen.getByText('Hej Hans, må jeg ringe?')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Merge now' })).toBeInTheDocument()
	})

	it('shows a long draft in full, with nothing to open', () => {
		renderCard({
			item: buildItem({
				latest_mention: buildMention({
					decision: buildDecision({ draft: { label: 'Email to Hans', body: LONG } }),
				}),
			}),
		})

		const region = screen.getByRole('region', { name: 'Email to Hans' })
		expect(region.textContent).toContain(LONG.trim())
		expect(screen.queryByRole('button', { name: 'Read all' })).not.toBeInTheDocument()
		expect(region.querySelector('.line-clamp-4')).toBeNull()
	})

	it('shows nothing for a draft the feed could not fill', () => {
		renderCard({
			item: buildItem({
				latest_mention: buildMention({
					decision: buildDecision({ draft: { object_id: 'gone' } }),
				}),
			}),
		})

		expect(screen.queryByRole('region', { name: 'Draft' })).not.toBeInTheDocument()
	})

	it('stacks several messages with their own Send and Skip, next to the card options', async () => {
		const onDraftAction = vi.fn().mockResolvedValue(undefined)
		renderCard({
			onDraftAction,
			onDraftsDone: vi.fn(),
			item: buildItem({
				latest_mention: buildMention({
					decision: buildDecision({
						drafts: [
							{ id: 'kenneth', label: 'LinkedIn DM', to: 'Kenneth', body: 'Hej Kenneth.' },
							{ id: 'dan', label: 'LinkedIn DM', to: 'Dan', body: 'Hej Dan.' },
						],
					}),
				}),
			}),
		})

		expect(screen.getByText('Hej Kenneth.')).toBeInTheDocument()
		expect(screen.getByText('Hej Dan.')).toBeInTheDocument()
		expect(screen.getAllByRole('button', { name: 'Skip' })).toHaveLength(2)
		expect(screen.getByRole('button', { name: 'Merge now' })).toBeInTheDocument()

		await userEvent.click(screen.getAllByRole('button', { name: 'Skip' })[0])
		expect(onDraftAction).toHaveBeenCalledWith(expect.objectContaining({ id: 'kenneth' }), 'skip')
	})

	it('shows no stack when the page gave the card no way to act on it', () => {
		renderCard({
			item: buildItem({
				latest_mention: buildMention({
					decision: buildDecision({ drafts: [{ id: 'a', body: 'Hej.' }] }),
				}),
			}),
		})

		expect(screen.queryByRole('button', { name: 'Skip' })).not.toBeInTheDocument()
	})

	it('renders a card with no draft exactly as before', () => {
		renderCard()

		expect(screen.queryByRole('region', { name: 'Draft' })).not.toBeInTheDocument()
	})
})

describe('FeedCard — full state', () => {
	it('leads with the agent ask and renders its options, not the object description', () => {
		renderCard()

		// The object's own name is context in the meta line now; the headline is
		// the decision the agent asked for.
		expect(screen.getByRole('link', { name: /Trigger settings rewrite/ })).toBeInTheDocument()
		expect(screen.getByText(/A page 200 people use every day was rewritten/)).toBeInTheDocument()
		// The row draws the summary in its box and leaves the question line out.
		expect(
			screen.queryByText('This ships to every workspace at once, so I will not merge it alone.'),
		).not.toBeInTheDocument()
		// The object's description no longer appears on the card at all.
		expect(
			screen.queryByText('A page people use every day was rewritten, and no human has opened it.'),
		).not.toBeInTheDocument()
		// The buttons are the agent's own labels; the recommended one's reasons sit
		// beneath them as one line, not as a box of bullets per option.
		expect(screen.getByRole('button', { name: 'Merge now' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Send back' })).toBeInTheDocument()
		expect(screen.queryByText(/^Suggested:/)).not.toBeInTheDocument()
		expect(screen.getByText('Ships with tonight deploy')).toBeInTheDocument()
		// The message box is the chat composer, named for the agent that asked.
		expect(screen.getByTestId('chat-composer')).toHaveAttribute(
			'data-placeholder',
			'Message Code Reviewer',
		)
	})

	// A review-status task used to be enough to invent Approve / Send back. Only
	// an agent-authored decision produces options now.
	it('offers no options on a mention with no decision, and renders the comment body', () => {
		renderCard({
			item: buildItem({
				latest_mention: buildMention({
					decision: null,
					content: 'Can you confirm the launch date?',
				}),
			}),
		})
		expect(screen.queryByRole('button', { name: 'Merge now' })).not.toBeInTheDocument()
		expect(screen.getByText('Can you confirm the launch date?')).toBeInTheDocument()
		expect(screen.getByTestId('chat-composer')).toBeInTheDocument()
	})

	// The reader answers on the card, so the whole comment is on the card. There
	// used to be a "Read the rest" link to the object for a truncated body.
	it('renders a long comment body in full, with nothing held behind a link', () => {
		const tail = 'The last line the reader must not have to click through for.'
		renderCard({
			item: buildItem({
				latest_mention: buildMention({
					decision: null,
					content: `Where should this land?

${'Context that runs long. '.repeat(40)}

${tail}`,
				}),
			}),
		})
		expect(screen.getByText(new RegExp(tail))).toBeInTheDocument()
		expect(screen.queryByText('Read the rest')).not.toBeInTheDocument()
	})

	// An item whose events were pruned still has to render something.
	it('falls back to the object title when there is no mention payload', () => {
		renderCard({ item: buildItem({ latest_mention: undefined }) })
		// The headline fell back to the object title, and the card's first line names the object.
		expect(screen.getAllByText('Trigger settings rewrite')).toHaveLength(2)
		// No decision, so the card only offers to open the task, without decide wording. No author, so no message box.
		expect(screen.getByRole('link', { name: 'Open the task' })).toBeInTheDocument()
		expect(screen.queryByRole('link', { name: 'Open the task to decide' })).not.toBeInTheDocument()
		expect(screen.queryByTestId('chat-composer')).not.toBeInTheDocument()
	})

	it('hands the taken option up to the feed', async () => {
		const onDecide = vi.fn()
		const user = userEvent.setup()
		renderCard({ onDecide })

		await user.click(screen.getByRole('button', { name: 'Merge now' }))
		await waitFor(() => expect(onDecide).toHaveBeenCalledTimes(1))
		expect(onDecide.mock.calls[0]?.[0]).toMatchObject({ id: 'merge_now', label: 'Merge now' })
	})

	// A typed answer belongs under the question, the same as a taken option.
	// Without it the reply lands as a loose comment on the object and the agent
	// that asked has to infer which of its asks was just answered.
	it('threads the composer under the comment that raised the card', async () => {
		mockCreateComment.mockClear()
		renderCard()
		await userEvent.click(screen.getByRole('button', { name: 'mock send' }))
		expect(mockCreateComment).toHaveBeenCalledWith(
			expect.objectContaining({ entity_id: 'task-1', parent_event_id: 42 }),
		)
	})

	// Sending a typed reply used to clear the box and show nothing; the feed now settles the
	// card to a receipt, and it needs the sent words to do it.
	it('hands the sent text up to the feed', async () => {
		const { props } = renderCard()
		await userEvent.click(screen.getByRole('button', { name: 'mock send' }))
		await waitFor(() => expect(props.onReplied).toHaveBeenCalledWith('Use the blue one'))
	})

	// The option is acknowledged with a 260ms beat before `onDecide` fires, and
	// `onDecide` posts a real reply. A bulk dismiss unmounts the card inside that
	// window, so an uncancelled timer would comment on a thread the reader just
	// cleared.
	it('does not decide when the card unmounts during the acknowledgement beat', async () => {
		const onDecide = vi.fn()
		const user = userEvent.setup()
		const { unmount } = renderCard({ onDecide })

		await user.click(screen.getByRole('button', { name: 'Merge now' }))
		unmount()
		// Comfortably past the 260ms beat — the cancelled timer must never fire.
		await new Promise((resolve) => setTimeout(resolve, 500))

		expect(onDecide).not.toHaveBeenCalled()
	})

	it('loads the thread only once the timeline history is opened', async () => {
		const user = userEvent.setup()
		renderCard()

		expect(mockUseEntityEvents).toHaveBeenCalledWith('ws-1', 'task-1', { enabled: false })
		await user.click(screen.getByRole('button', { name: /Show timeline history/ }))
		await waitFor(() =>
			expect(mockUseEntityEvents).toHaveBeenLastCalledWith('ws-1', 'task-1', { enabled: true }),
		)
		expect(screen.getByText('On this item')).toBeInTheDocument()
	})
})

describe('FeedCard — card with no object', () => {
	function buildObjectlessItem(): UnreadItem {
		return {
			entity_type: 'notification',
			entity_id: 'n-1',
			unread_count: 1,
			mentioning_unread_count: 1,
			max_unread_attention: null,
			latest_event_id: null,
			latest_activity_at: new Date(Date.now() - 5 * 3_600_000).toISOString(),
			curated: {
				headline: 'Yesterday: 38 runs, $3.20.',
				rationale: 'Today: ░░░░░░░░░░ $0.00 of $10.00 so far.',
			},
		}
	}

	it('shows the headline and body with nothing to open or reply to', () => {
		renderCard({ item: buildObjectlessItem() })
		expect(screen.getByText('Yesterday: 38 runs, $3.20.')).toBeInTheDocument()
		expect(screen.getByText(/Today: .* \$0\.00 of \$10\.00 so far\./)).toBeInTheDocument()
		expect(screen.queryByTestId('chat-composer')).not.toBeInTheDocument()
		expect(screen.queryByRole('link')).not.toBeInTheDocument()
		expect(screen.queryByRole('button', { name: /Show timeline history/ })).not.toBeInTheDocument()
	})

	it('can be dismissed', async () => {
		const user = userEvent.setup()
		const { props } = renderCard({ item: buildObjectlessItem() })
		await user.click(screen.getByRole('button', { name: 'Mark as read' }))
		expect(props.onMarkRead).toHaveBeenCalledTimes(1)
	})

	it('still gives a card tied to an object its link and composer', () => {
		renderCard()
		expect(screen.getByTestId('chat-composer')).toBeInTheDocument()
		expect(screen.getByRole('link')).toBeInTheDocument()
	})
})

describe('FeedCard — decided state', () => {
	it('shows the receipt for the option that was taken, with nothing to take back', () => {
		renderCard({ item: sendingItem, decided: { id: 'merge_now', label: 'Merge now' } })

		const receipt = screen.getByTestId('decision-receipt')
		expect(receipt).toHaveTextContent('Merge now')
		expect(receipt).toHaveTextContent('Sent to Code Reviewer')
		expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
		// The card's own controls are gone once it has been answered.
		expect(screen.queryByRole('button', { name: 'Send back' })).not.toBeInTheDocument()
	})

	it('records an option that is not a send instead of claiming it was sent', () => {
		renderCard({ item: sendingItem, decided: { id: 'hold', label: 'Hold' } })

		const receipt = screen.getByTestId('decision-receipt')
		expect(receipt).toHaveTextContent('Hold')
		expect(receipt).toHaveTextContent('Recorded')
		expect(receipt).not.toHaveTextContent('Sent to')
	})

	it('keeps the question and who answered on the receipt', () => {
		renderCard({ item: sendingItem, decided: { id: 'hold', label: 'Hold' } })

		const receipt = screen.getByTestId('decision-receipt')
		expect(receipt).toHaveTextContent(sendingItem.latest_mention?.decision?.title ?? '')
		expect(receipt).toHaveTextContent('You, just now')
	})
})

// Regression: a comment authored by one actor on an object driven by another
// was rendering the driver's name in the "from …" attribution, so the reader
// saw a card that read as coming from themselves (or from whoever owned the
// object) instead of from the actor who actually wrote it.
describe('FeedCard — mention author vs object driver', () => {
	// Driver is Magnus (the human reader), sender is Code Reviewer (the agent
	// that pinged him). Every surface that names the message's author must
	// name Code Reviewer, not Magnus.
	const magnusDriven = buildItem({
		object: {
			id: 'task-1',
			workspaceId: 'ws-1',
			type: 'task',
			title: 'Trigger settings rewrite',
			content: 'A page people use every day was rewritten, and no human has opened it.',
			status: 'in_review',
			metadata: null,
			driver: 'human-1',
			activeSessionId: null,
			createdBy: 'human-1',
			createdAt: null,
			updatedAt: null,
		},
		latest_mention: buildMention({ actor_id: 'agent-1' }),
	})

	it('attributes the collapsed row to the mention author, not the object driver', () => {
		renderCard({ expanded: false, item: magnusDriven })
		expect(screen.getByText('Code Reviewer')).toBeInTheDocument()
		expect(screen.queryByText('Magnus')).not.toBeInTheDocument()
	})

	it('attributes the expanded meta line to the mention author, not the object driver', () => {
		renderCard({ item: magnusDriven })
		expect(screen.getByText('Code Reviewer')).toBeInTheDocument()
		expect(screen.queryByText('Magnus')).not.toBeInTheDocument()
	})

	it('threads the receipt back to the mention author, not the object driver', () => {
		renderCard({
			item: buildItem({
				object: magnusDriven.object,
				latest_mention: sendingItem.latest_mention,
			}),
			decided: { id: 'merge_now', label: 'Merge now' },
		})
		const receipt = screen.getByTestId('decision-receipt')
		expect(receipt).toHaveTextContent('Sent to Code Reviewer')
		expect(receipt).not.toHaveTextContent('Sent to Magnus')
	})

	it('sends the reply receipt to the mention author, not the driver', () => {
		renderCard({ expanded: false, replied: true, item: magnusDriven })
		const receipt = screen.getByTestId('reply-receipt')
		expect(receipt).toHaveTextContent('Sent to Code Reviewer')
		expect(receipt).not.toHaveTextContent('Sent to Magnus')
	})
})
