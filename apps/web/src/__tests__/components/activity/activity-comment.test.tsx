import { ActivityComment } from '@/components/activity/activity-comment'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { buildEventResponse } from '../../factories'
import { TestWrapper } from '../../setup'

type ViewedActor = { id: string; name: string; type: string; email: null }

const { createMutate, editMutate, viewedActor } = vi.hoisted(() => ({
	createMutate: vi.fn(),
	editMutate: vi.fn(),
	// The author useActor() resolves; a test swaps it to render an agent's comment.
	viewedActor: {
		current: { id: 'actor-1', name: 'Alice', type: 'human', email: null } as ViewedActor,
	},
}))

// Keep the real router (other tests here rely on it) but give Link a plain anchor,
// so an agent's name link renders without a router provider.
vi.mock('@tanstack/react-router', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@tanstack/react-router')>()
	const { mockTanStackRouter } = await import('../../mocks/router')
	return { ...actual, Link: mockTanStackRouter().Link }
})

vi.mock('@/hooks/use-conversations', () => ({
	useConversationsInfinite: () => ({ data: undefined }),
}))

vi.mock('@/hooks/use-actors', () => ({
	useActor: () => ({ data: viewedActor.current }),
	useActors: () => ({
		data: [
			{ id: 'actor-1', name: 'Alice', type: 'human', email: null, isSystem: false },
			{ id: 'actor-2', name: 'Bob', type: 'agent', email: null, isSystem: false },
			{
				id: 'actor-3',
				name: 'Senior Developer',
				type: 'agent',
				email: null,
				isSystem: false,
			},
		],
	}),
}))

vi.mock('@/hooks/use-events', () => ({
	useCreateComment: () => ({ mutate: createMutate, isPending: false }),
}))

vi.mock('@/hooks/use-edit-comment', () => ({
	useEditComment: () => ({ mutate: editMutate, isPending: false }),
}))

vi.mock('@/hooks/use-files', () => ({
	useFiles: () => ({ data: [] }),
}))

vi.mock('@/lib/auth', () => ({
	getStoredActor: () => ({ id: 'actor-1', name: 'Alice', type: 'human' }),
}))

describe('ActivityComment', () => {
	it('collapses replies behind a count + note toggle when asked', async () => {
		const user = userEvent.setup()
		const root = buildEventResponse({ id: 1, action: 'commented', data: { content: 'Root' } })
		const replies = [
			buildEventResponse({ id: 2, action: 'commented', data: { content: 'First reply' } }),
			buildEventResponse({
				id: 3,
				actorId: 'actor-2',
				action: 'commented',
				data: { content: 'Second reply' },
			}),
		]
		render(
			<ActivityComment
				event={root}
				replies={replies}
				workspaceId="ws-1"
				objectId="obj-1"
				collapsibleReplies
			/>,
		)

		expect(screen.queryByText('First reply')).not.toBeInTheDocument()
		const toggle = screen.getByRole('button', { name: /2 replies/ })
		expect(toggle).toHaveTextContent('last from Bob')

		await user.click(toggle)
		expect(screen.getByText('First reply')).toBeInTheDocument()
		expect(screen.getByText('Second reply')).toBeInTheDocument()
	})

	it('opens a collapsed thread when focusEventId is one of its replies, and anchors every row', () => {
		const root = buildEventResponse({ id: 1, action: 'commented', data: { content: 'Root' } })
		const replies = [
			buildEventResponse({ id: 2, action: 'commented', data: { content: 'First reply' } }),
			buildEventResponse({ id: 3, action: 'commented', data: { content: 'Second reply' } }),
		]
		const { container } = render(
			<ActivityComment
				event={root}
				replies={replies}
				workspaceId="ws-1"
				objectId="obj-1"
				collapsibleReplies
				focusEventId={3}
			/>,
		)

		expect(screen.getByText('Second reply')).toBeInTheDocument()
		// The root keeps its wrapper id; replies get one too; every row carries the jump target.
		expect(container.querySelector('#comment-1')).not.toBeNull()
		expect(container.querySelector('#comment-3')).not.toBeNull()
		for (const id of [1, 2, 3]) {
			expect(container.querySelector(`[data-comment-id="${id}"]`)).not.toBeNull()
		}
	})

	it('keeps the thread collapsed when focusEventId points elsewhere', () => {
		const root = buildEventResponse({ id: 1, action: 'commented', data: { content: 'Root' } })
		const replies = [
			buildEventResponse({ id: 2, action: 'commented', data: { content: 'First reply' } }),
		]
		render(
			<ActivityComment
				event={root}
				replies={replies}
				workspaceId="ws-1"
				objectId="obj-1"
				collapsibleReplies
				focusEventId={99}
			/>,
		)
		expect(screen.queryByText('First reply')).not.toBeInTheDocument()
	})

	it('hands the reply target up to the caller instead of opening its own composer', async () => {
		const user = userEvent.setup()
		const onReplyTo = vi.fn()
		const root = buildEventResponse({ id: 7, action: 'commented', data: { content: 'Root' } })
		render(
			<ActivityComment event={root} workspaceId="ws-1" objectId="obj-1" onReplyTo={onReplyTo} />,
		)

		await user.click(screen.getByRole('button', { name: 'Reply' }))
		expect(onReplyTo).toHaveBeenCalledWith(root, 'Alice')
	})

	it('renders actor name', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: 'Hello' },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)
		expect(screen.getByText('Alice')).toBeInTheDocument()
	})

	it('renders comment content', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: 'This looks good' },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)
		expect(screen.getByText('This looks good')).toBeInTheDocument()
	})

	it('renders @mentions as styled chips', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: 'Hey @Bob what do you think?' },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)
		expect(screen.getByText('@Bob')).toBeInTheDocument()
	})

	it('draws a name tagged through the picker as the brand chip', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: 'cc @Bob on the storage call', mentions: ['actor-2'] },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)
		const chip = screen.getByText('@Bob')
		expect(chip).toHaveClass('bg-brand/10', 'text-brand', 'font-semibold')
	})

	it('draws a tag of yourself amber, like a tag of yourself in chat', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: 'cc @Alice on the storage call', mentions: ['actor-1'] },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)
		const chip = screen.getAllByText('@Alice')[0]
		expect(chip).toHaveClass('bg-warning/10', 'text-warning', 'font-semibold')
		expect(chip).not.toHaveClass('bg-brand/10')
	})

	it('leaves a name with no stored id in the existing highlight', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: 'cc @Bob on the storage call', mentions: ['actor-3'] },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)
		const chip = screen.getByText('@Bob')
		expect(chip).toHaveClass('bg-primary/10', 'text-primary')
		expect(chip).not.toHaveClass('bg-brand/10')
	})

	it('leaves an old comment with no stored ids in the existing highlight', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: 'cc @Bob on the storage call' },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)
		const chip = screen.getByText('@Bob')
		expect(chip).toHaveClass('bg-primary/10', 'text-primary')
		expect(chip).not.toHaveClass('bg-brand/10')
	})

	it('highlights multi-word @mentions in full', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: 'Hey @Senior Developer can you review?' },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)
		const chip = screen.getByText('@Senior Developer')
		expect(chip).toBeInTheDocument()
		expect(chip.tagName).toBe('BUTTON')
		expect(screen.queryByText('@Senior')).not.toBeInTheDocument()
	})

	it('does not chip an actor name embedded inside a longer word', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: 'Talked to @Bobby yesterday' },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)
		expect(screen.queryByText('@Bob')).not.toBeInTheDocument()
	})

	it('renders replies inline without a toggle', () => {
		const event = buildEventResponse({
			id: 1,
			action: 'commented',
			data: { content: 'Thread starter' },
		})
		const replies = [
			buildEventResponse({
				id: 2,
				action: 'commented',
				data: { content: 'Reply one', parentEventId: 1 },
			}),
		]

		render(<ActivityComment event={event} replies={replies} workspaceId="ws-1" objectId="obj-1" />)

		expect(screen.getByText('Reply one')).toBeInTheDocument()
	})

	it('renders multiple replies inline', () => {
		const event = buildEventResponse({
			id: 1,
			action: 'commented',
			data: { content: 'Thread' },
		})
		const replies = [
			buildEventResponse({ id: 2, action: 'commented', data: { content: 'R1' } }),
			buildEventResponse({ id: 3, action: 'commented', data: { content: 'R2' } }),
		]

		render(<ActivityComment event={event} replies={replies} workspaceId="ws-1" objectId="obj-1" />)

		expect(screen.getByText('R1')).toBeInTheDocument()
		expect(screen.getByText('R2')).toBeInTheDocument()
	})

	it('shows a Reply action button on the top-level comment when there are no replies', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: 'Test' },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)
		expect(screen.getByRole('button', { name: 'Reply' })).toBeInTheDocument()
	})

	it('keeps the Reply action visible by default on touch (hover-revealed only on hover-capable devices)', () => {
		// The Reply icon used to be `opacity-0 group-hover:opacity-100` — invisible
		// on touch. A later attempt used `sm:opacity-0 sm:group-hover:opacity-100`
		// which left iPad portrait (≥640px, touch, no hover) permanently invisible.
		// The contract is: visible by default; fades behind hover only on devices
		// that actually have hover (the `can-hover` variant maps to
		// `@media (hover: hover)`). Encoded here so a future refactor can't
		// silently re-hide it on touch again.
		const event = buildEventResponse({
			action: 'commented',
			data: { content: 'Test' },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)
		const reply = screen.getByRole('button', { name: 'Reply' })
		expect(reply.className).toMatch(/(^|\s)opacity-100($|\s)/)
		expect(reply.className).toMatch(/can-hover:opacity-0/)
		expect(reply.className).toMatch(/can-hover:group-hover:opacity-100/)
		// Guard against re-introducing a viewport-only gate that breaks touch tablets.
		expect(reply.className).not.toMatch(/\bsm:opacity-0\b/)
	})

	it('shows the Reply action button only on the last reply when replies exist', () => {
		const event = buildEventResponse({
			id: 1,
			action: 'commented',
			data: { content: 'Thread' },
		})
		const replies = [
			buildEventResponse({ id: 2, action: 'commented', data: { content: 'R1' } }),
			buildEventResponse({ id: 3, action: 'commented', data: { content: 'R2' } }),
		]

		render(<ActivityComment event={event} replies={replies} workspaceId="ws-1" objectId="obj-1" />)

		expect(screen.getAllByRole('button', { name: 'Reply' })).toHaveLength(1)
	})

	it('shows reply input on Reply click', async () => {
		const user = userEvent.setup()
		const event = buildEventResponse({
			action: 'commented',
			data: { content: 'Test' },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)

		await user.click(screen.getByRole('button', { name: 'Reply' }))
		expect(screen.getAllByRole('textbox', { name: 'Comment' }).length).toBeGreaterThanOrEqual(1)
	})

	it('puts the caret in the reply box when Reply is clicked', async () => {
		const user = userEvent.setup()
		const event = buildEventResponse({ action: 'commented', data: { content: 'Test' } })
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)

		await user.click(screen.getByRole('button', { name: 'Reply' }))
		expect(screen.getByRole('textbox', { name: 'Comment' })).toHaveFocus()
	})

	it('closes the reply box on Esc and returns focus to the Reply button', async () => {
		const user = userEvent.setup()
		const event = buildEventResponse({ action: 'commented', data: { content: 'Test' } })
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)

		await user.click(screen.getByRole('button', { name: 'Reply' }))
		await user.keyboard('{Escape}')
		expect(screen.queryByRole('textbox', { name: 'Comment' })).not.toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Reply' })).toHaveFocus()
	})

	it('renders markdown formatting in comment bodies', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: '**bold** *italic* ~~strike~~ `code`' },
		})
		const { container } = render(
			<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />,
		)
		expect(container.querySelector('strong')?.textContent).toBe('bold')
		expect(container.querySelector('em')?.textContent).toBe('italic')
		expect(container.querySelector('del')?.textContent).toBe('strike')
		expect(container.querySelector('code')?.textContent).toBe('code')
	})

	it('renders ordered and unordered lists', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: '- one\n- two\n\n1. first\n2. second' },
		})
		const { container } = render(
			<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />,
		)
		expect(container.querySelector('ul')).not.toBeNull()
		expect(container.querySelector('ol')).not.toBeNull()
	})

	it('renders blockquotes and links', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: '> quoted text\n\n[link](https://example.com)' },
		})
		const { container } = render(
			<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />,
		)
		expect(container.querySelector('blockquote')).not.toBeNull()
		const anchor = container.querySelector('a')
		expect(anchor?.getAttribute('href')).toBe('https://example.com')
	})

	it('does not render markdown headings as <h1>', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: '# Important heading' },
		})
		const { container } = render(
			<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />,
		)
		expect(container.querySelector('h1')).toBeNull()
		expect(container.querySelector('h2')).toBeNull()
		expect(screen.getByText('Important heading')).toBeInTheDocument()
	})

	it('renders mention chip together with markdown formatting', () => {
		const event = buildEventResponse({
			action: 'commented',
			data: { content: 'Hey @Bob this is **important**' },
		})
		const { container } = render(
			<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />,
		)
		const chip = screen.getByText('@Bob')
		expect(chip.tagName).toBe('BUTTON')
		expect(container.querySelector('strong')?.textContent).toBe('important')
	})

	it('renders the comment timestamp in a fixed-width tabular-nums mono column (AC-U3)', () => {
		const event = buildEventResponse({
			action: 'commented',
			createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
			data: { content: 'Hello' },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)
		const timeEl = screen.getByText(/ago|now/) as HTMLElement
		expect(timeEl.tagName).toBe('TIME')
		expect(timeEl).toHaveClass('font-mono')
		expect(timeEl).toHaveClass('tabular-nums')
		expect(timeEl).toHaveClass('w-14')
		expect(timeEl).toHaveClass('text-right')
		expect(timeEl).toHaveClass('shrink-0')
	})

	it('clicking Reply on the last reply opens the input on the parent thread', async () => {
		const user = userEvent.setup()
		const event = buildEventResponse({
			id: 1,
			action: 'commented',
			data: { content: 'Thread' },
		})
		const replies = [
			buildEventResponse({
				id: 2,
				action: 'commented',
				data: { content: 'R1', parentEventId: 1 },
			}),
		]

		render(<ActivityComment event={event} replies={replies} workspaceId="ws-1" objectId="obj-1" />)

		await user.click(screen.getByRole('button', { name: 'Reply' }))

		expect(screen.getAllByRole('textbox', { name: 'Comment' }).length).toBeGreaterThanOrEqual(1)
	})
	it('renders a long bubble comment in full, formatted, with no Show more toggle', () => {
		const tail = 'the very last words of a long comment'
		const content = `This **matters** and [the retry window](/ws-1/objects/abc) explains why. ${'padding words to make this comment long '.repeat(8)}${tail}`
		const event = buildEventResponse({
			id: 1,
			action: 'commented',
			data: { content },
		})

		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" variant="bubble" />)

		expect(screen.queryByRole('button', { name: /show (more|less)/i })).not.toBeInTheDocument()
		expect(document.body.textContent).toContain(tail)
		expect(screen.getByText('matters').tagName).toBe('STRONG')
		expect(screen.getByRole('link', { name: 'the retry window' })).toBeInTheDocument()
		expect(document.body.textContent).not.toContain('**matters**')
	})
	describe('a decision posted as a reply', () => {
		const decision = {
			title: 'Ship the retry backoff?',
			summary: '3 sessions stalled last night. The patch is written and tested.',
			options: [
				{ label: 'Hold', consequences: ['Nothing ships', 'Stalls keep happening'] },
				{ label: 'Ship', recommended: true, consequences: ['Goes out tonight', 'No rollback'] },
			],
		}
		const root = buildEventResponse({ id: 1, action: 'commented', data: { content: 'Thread' } })
		const decisionReply = buildEventResponse({
			id: 2,
			actorId: 'actor-2',
			action: 'commented',
			data: { content: 'Pick one', parentEventId: 1, decision },
		})

		beforeEach(() => createMutate.mockReset())

		it('shows the Needs you badge and the option buttons, as on a root comment', () => {
			render(
				<ActivityComment
					event={root}
					replies={[decisionReply]}
					workspaceId="ws-1"
					objectId="obj-1"
					variant="bubble"
				/>,
				{ wrapper: TestWrapper },
			)

			expect(screen.getByText('Needs you')).toBeInTheDocument()
			expect(screen.getByRole('button', { name: /Ship/ })).toBeInTheDocument()
			expect(screen.getByRole('button', { name: /Hold/ })).toBeInTheDocument()
		})

		it('posts the taken option threaded under the reply that asked', async () => {
			const user = userEvent.setup()
			render(
				<ActivityComment
					event={root}
					replies={[decisionReply]}
					workspaceId="ws-1"
					objectId="obj-1"
				/>,
				{ wrapper: TestWrapper },
			)

			await user.click(screen.getByRole('button', { name: /Ship/ }))

			expect(createMutate).toHaveBeenCalledTimes(1)
			expect(createMutate.mock.calls[0][0]).toMatchObject({
				entity_id: 'obj-1',
				content: 'Ship',
				parent_event_id: 2,
			})
		})

		it('shows it answered once a later reply carries an option label', () => {
			const answer = buildEventResponse({
				id: 3,
				action: 'commented',
				data: { content: 'Hold', parentEventId: 1 },
			})
			render(
				<ActivityComment
					event={root}
					replies={[decisionReply, answer]}
					workspaceId="ws-1"
					objectId="obj-1"
				/>,
				{ wrapper: TestWrapper },
			)

			expect(screen.getByText(/Answered:/)).toBeInTheDocument()
			expect(screen.queryByRole('button', { name: /Ship/ })).not.toBeInTheDocument()
		})

		it('ignores an option-label reply posted before the ask', () => {
			const earlier = buildEventResponse({
				id: 2,
				action: 'commented',
				data: { content: 'Hold', parentEventId: 1 },
			})
			const ask = { ...decisionReply, id: 3 }
			render(
				<ActivityComment
					event={root}
					replies={[earlier, ask]}
					workspaceId="ws-1"
					objectId="obj-1"
				/>,
				{ wrapper: TestWrapper },
			)

			expect(screen.queryByText(/Answered:/)).not.toBeInTheDocument()
			expect(screen.getByRole('button', { name: /Ship/ })).toBeInTheDocument()
		})
	})

	describe('editing your own comment', () => {
		beforeEach(() => {
			editMutate.mockClear()
			localStorage.setItem('ff:comment-edit', 'on')
		})
		afterEach(() => localStorage.removeItem('ff:comment-edit'))

		it('lets the author edit and saves the new text', async () => {
			const user = userEvent.setup()
			const event = buildEventResponse({ id: 11, action: 'commented', data: { content: 'Draft' } })
			render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />, {
				wrapper: TestWrapper,
			})

			await user.click(screen.getByRole('button', { name: 'Edit' }))
			const box = screen.getByRole('textbox', { name: 'Edit your comment' })
			await user.clear(box)
			await user.type(box, 'Better words')
			await user.click(screen.getByRole('button', { name: 'Save' }))

			expect(editMutate).toHaveBeenCalledWith(
				{ eventId: 11, content: 'Better words' },
				expect.anything(),
			)
		})

		it('offers no Edit on someone else’s comment', () => {
			const event = buildEventResponse({
				actorId: 'actor-2',
				action: 'commented',
				data: { content: 'Not yours' },
			})
			render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />, {
				wrapper: TestWrapper,
			})
			expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
		})

		it('offers no Edit with the flag off', () => {
			localStorage.setItem('ff:comment-edit', 'off')
			const event = buildEventResponse({ action: 'commented', data: { content: 'Mine' } })
			render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />, {
				wrapper: TestWrapper,
			})
			expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
		})

		it('marks an edited comment', () => {
			const event = buildEventResponse({
				action: 'commented',
				data: { content: 'Fixed', editedAt: '2026-01-02T00:00:00Z' },
			})
			render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />, {
				wrapper: TestWrapper,
			})
			expect(screen.getByText('(edited)')).toBeInTheDocument()
		})
	})
})

describe('ActivityComment AI marker', () => {
	afterEach(() => {
		viewedActor.current = { id: 'actor-1', name: 'Alice', type: 'human', email: null }
	})

	it('marks a comment written by an agent with the AI badge', () => {
		viewedActor.current = { id: 'actor-2', name: 'Bob', type: 'agent', email: null }
		const event = buildEventResponse({
			id: 1,
			actorId: 'actor-2',
			action: 'commented',
			data: { content: 'Done.' },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)

		expect(screen.getByTestId('ai-badge')).toBeInTheDocument()
	})

	it('does not mark a comment written by a person', () => {
		const event = buildEventResponse({
			id: 1,
			actorId: 'actor-1',
			action: 'commented',
			data: { content: 'Looks good.' },
		})
		render(<ActivityComment event={event} workspaceId="ws-1" objectId="obj-1" />)

		expect(screen.queryByTestId('ai-badge')).not.toBeInTheDocument()
	})
})
