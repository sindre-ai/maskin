import { clearDraftEdit, getDraftEdit } from '@/lib/draft-edits'
import { render as rtlRender, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'
import { unfoldCards } from '../../unfold-cards'

// The draft box reads the query client, as the real card's tree provides it.
const render = (ui: React.ReactElement) => rtlRender(ui, { wrapper: TestWrapper })

const useObject = vi.fn()
const updateMutate = vi.fn()
const approveMutate = vi.fn()
const sendMutate = vi.fn()
let sendPending = false
let approveError: Error | null = null
const chatMessages = vi.fn()

vi.mock('@/hooks/use-conversation', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/hooks/use-conversation')>()),
	useSendMessage: () => ({ mutate: sendMutate, isPending: sendPending }),
	useConversationMessages: () => ({ data: chatMessages() }),
}))
vi.mock('@/lib/auth', () => ({ getStoredActor: () => ({ id: 'me', name: 'Me', type: 'human' }) }))

vi.mock('@/hooks/use-objects', () => ({
	useObject: (id: string) => useObject(id),
	useUpdateObject: () => ({ mutate: updateMutate, mutateAsync: vi.fn(), error: null }),
}))
vi.mock('@/hooks/use-draft-editor', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/hooks/use-draft-editor')>()),
	useApproveDraft: () => ({ mutate: approveMutate, isPending: false, error: approveError }),
}))
vi.mock('@/components/shared/file-preview', () => ({
	FilePreview: ({ fileId }: { fileId: string }) => <div data-testid="file-preview">{fileId}</div>,
	isPreviewableFile: (mime: string) =>
		/^(text\/|image\/(png|jpeg|gif|webp))/.test(mime) || mime === 'application/xhtml+xml',
}))
const useFiles = vi.fn()
vi.mock('@/hooks/use-files', () => ({
	useFiles: (...args: unknown[]) => useFiles(...args),
}))
vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({ data: [{ id: 'actor-1', name: 'Developer', type: 'agent' }] }),
}))
vi.mock('@/hooks/use-object-type-label', () => ({
	useObjectTypeLabel: () => (type: string) => type,
}))
vi.mock('@/lib/workspace-context', async (importOriginal) => ({
	// Keep the real WorkspaceContext: useCanWrite reads it directly.
	...(await importOriginal<typeof import('@/lib/workspace-context')>()),
	useWorkspace: () => ({
		workspace: {
			settings: {
				statuses: { task: ['backlog', 'in_review', 'done'] },
				field_definitions: { task: [{ name: 'priority', type: 'enum' }] },
			},
		},
	}),
}))
vi.mock('@/components/objects/property-selects', () => ({
	StatusSelect: ({
		current,
		options,
		onChange,
	}: {
		current: string
		options: string[]
		onChange: (status: string) => void
	}) => (
		<select aria-label="Status" value={current} onChange={(e) => onChange(e.target.value)}>
			{options.map((o) => (
				<option key={o} value={o}>
					{o}
				</option>
			))}
		</select>
	),
}))
vi.mock('@tanstack/react-router', () => ({
	Link: ({
		children,
		className,
		onClick,
	}: {
		children: React.ReactNode
		className?: string
		onClick?: (e: React.MouseEvent) => void
	}) => (
		<a href="/x" className={className} onClick={onClick}>
			{children}
		</a>
	),
}))

import {
	LinkedCardOrLink,
	LinkedObjectCard,
	SKIP_DRAFT_TEXT,
	outsideChatLinkedCards,
} from '@/components/chat/linked-object-preview'
import { LinkedPanelContext } from '@/components/chat/linked-panel-context'

const ID = 'a7167fde-3f84-42ce-800d-2ba2362944ea'
const WS = 'ws-1'
const CHAT = 'chat-1'
const AGENT = 'agent-1'
// What the card sends along so the server tells the agent; nothing is posted in the chat.
const CARD = { conversation_id: CHAT, agent_id: AGENT }

function objectRow(overrides: Record<string, unknown> = {}) {
	return {
		id: ID,
		workspaceId: WS,
		type: 'task',
		title: 'LinkedIn note to Catja',
		status: 'in_review',
		content: 'Hej Catja, tillykke med fusionen.',
		...overrides,
	}
}

function renderCard(props: { conversationId?: string; agentId?: string } = {}) {
	return render(<LinkedObjectCard workspaceId={WS} objectId={ID} {...props} />)
}

// What the card hands the approve step: the draft as it read, and the chat whose agent is told.
const approvedAs = (hash: string) => ({
	draft: expect.objectContaining({
		object_id: ID,
		preview: expect.objectContaining({ content_hash: hash }),
	}),
	chat: CARD,
})

const DRAFT_PREVIEW = {
	kind: 'email',
	label: 'Email',
	provider: 'gmail',
	recipients: [],
	subject: 'Hello',
	details: [],
	body: 'Hej Catja, tillykke med fusionen.',
	maxLength: null,
	missing: [],
	warnings: [],
	content_hash: 'hash-0',
	delivery: { state: 'draft', at: null },
}

// An ordinary object starts contracted; click its top to read the text. A draft starts open,
// so there is nothing to click.
async function expand() {
	if (screen.queryByRole('button', { name: 'Expand preview' })) {
		await userEvent.click(screen.getByText('LinkedIn note to Catja'))
	}
}

describe('LinkedObjectCard', () => {
	beforeEach(() => {
		useObject.mockReset()
		updateMutate.mockReset()
		approveMutate.mockReset()
		sendMutate.mockReset()
		sendPending = false
		chatMessages.mockReset()
	})

	// What the server adds to an object an integration can deliver.
	function previewOf(overrides: Record<string, unknown> = {}) {
		return {
			kind: 'linkedin_message',
			label: 'LinkedIn message',
			provider: 'linkedin-unipile',
			recipients: [],
			subject: null,
			body: 'Hej Catja, tillykke med fusionen.',
			maxLength: 8000,
			missing: [],
			warnings: [],
			content_hash: 'hash-1',
			delivery: { state: 'draft', at: null },
			...overrides,
		}
	}

	it('shows what the draft answers and who it goes to, above the text', async () => {
		useObject.mockReturnValue({
			data: objectRow({
				preview: previewOf({
					context: 'We already have governance and culture.',
					recipients: [{ role: 'to', name: 'Liz Benison', address: null }],
				}),
			}),
		})
		renderCard({ conversationId: CHAT, agentId: AGENT })
		await expand()
		const quoted = screen.getByText('We already have governance and culture.')
		expect(screen.getByText('Liz Benison wrote')).toBeInTheDocument()
		expect(screen.getByText('Liz Benison')).toBeInTheDocument()
		const text = screen.getByText(/tillykke med fusionen/)
		expect(quoted.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
	})

	it('shows the message being answered above the reply, labelled with who wrote it', async () => {
		useObject.mockReturnValue({
			data: objectRow({
				preview: previewOf({
					context: 'Can we meet Thursday?',
					recipients: [{ role: 'to', name: 'Liz Benison', address: 'liz@example.com' }],
				}),
			}),
		})
		renderCard({ conversationId: CHAT, agentId: AGENT })
		await expand()
		expect(screen.getByText('Liz Benison wrote')).toBeInTheDocument()
		const quoted = screen.getByText('Can we meet Thursday?')
		const reply = screen.getByText(/tillykke med fusionen/)
		expect(quoted.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
	})

	it('shows the title and text of an object the message links to', async () => {
		useObject.mockReturnValue({ data: objectRow() })
		renderCard()
		await expand()
		expect(screen.getByText('LinkedIn note to Catja')).toBeInTheDocument()
		expect(screen.getByText(/tillykke med fusionen/)).toBeInTheDocument()
		expect(screen.getByRole('link', { name: /Open/ })).toBeInTheDocument()
	})

	it('says what the object is about, from its metadata, on the open card and not on the folded row', async () => {
		useObject.mockReturnValue({
			data: objectRow({
				metadata: { source: 'sales_conversation', channel: 'linkedin_dm', priority: 'P1' },
			}),
		})
		renderCard()
		expect(screen.queryByText('LinkedIn message · P1')).not.toBeInTheDocument()
		await expand()
		expect(screen.getByText('LinkedIn message · P1')).toBeInTheDocument()
	})

	describe('standalone, beside a loop view', () => {
		const renderStandalone = (onAction = vi.fn()) => {
			render(
				<LinkedObjectCard
					workspaceId={WS}
					objectId={ID}
					standalone
					defaultExpanded
					onAction={onAction}
				/>,
			)
			return onAction
		}

		it('moves the status as the person, with no chat, and only if the object is still in the status shown', async () => {
			useObject.mockReturnValue({ data: objectRow() })
			const onAction = renderStandalone()
			await userEvent.click(screen.getByRole('button', { name: /Move to Done/ }))
			expect(updateMutate).toHaveBeenCalledWith({
				id: ID,
				data: { status: 'done', chat: undefined, expected_status: 'in_review' },
			})
			expect(onAction).toHaveBeenCalledWith('status_change')
		})

		it('still draws the header, title and status for an object with no text', () => {
			useObject.mockReturnValue({ data: objectRow({ content: '' }) })
			renderStandalone()
			expect(screen.getByText('LinkedIn note to Catja')).toBeInTheDocument()
			expect(screen.getByRole('combobox', { name: 'Status' })).toHaveValue('in_review')
		})

		it('sends no expected status from a chat card, and still draws nothing for an object with no text', async () => {
			useObject.mockReturnValue({ data: objectRow() })
			renderCard({ conversationId: CHAT, agentId: AGENT })
			await expand()
			await userEvent.click(screen.getByRole('button', { name: /Move to Done/ }))
			expect(updateMutate).toHaveBeenCalledWith({ id: ID, data: { status: 'done', chat: CARD } })
			useObject.mockReturnValue({ data: objectRow({ content: '' }) })
			const { container } = render(<LinkedObjectCard workspaceId={WS} objectId={ID} />)
			expect(container).toBeEmptyDOMElement()
		})
	})

	it('shows nothing for an object from another workspace', () => {
		useObject.mockReturnValue({ data: objectRow({ workspaceId: 'other' }) })
		const { container } = renderCard()
		expect(container).toBeEmptyDOMElement()
	})

	it('shows nothing while loading, when missing, or when the object has no text', () => {
		for (const result of [{ data: undefined }, { data: objectRow({ content: '  ' }) }]) {
			useObject.mockReturnValue(result)
			const { container } = renderCard()
			expect(container).toBeEmptyDOMElement()
		}
	})

	it('is a preview only, with no status menu or next-phase button, when it has no chat to tell', () => {
		useObject.mockReturnValue({ data: objectRow() })
		renderCard()
		expect(screen.queryByLabelText('Status')).not.toBeInTheDocument()
		expect(screen.queryByRole('button', { name: /Move to/ })).not.toBeInTheDocument()
	})

	it('lists the workspace statuses for the type and moves the object to the chosen one', async () => {
		useObject.mockReturnValue({ data: objectRow() })
		renderCard({ conversationId: CHAT, agentId: AGENT })
		await expand()
		const menu = screen.getByLabelText('Status')
		expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
			'backlog',
			'in_review',
			'done',
		])
		await userEvent.selectOptions(menu, 'done')
		// The chat rides along with the move: the server tells the agent, no message is posted.
		expect(updateMutate).toHaveBeenCalledWith({ id: ID, data: { status: 'done', chat: CARD } })
	})

	it('offers the next phase in the workspace order as a button that moves and tells the agent', async () => {
		useObject.mockReturnValue({ data: objectRow() })
		renderCard({ conversationId: CHAT, agentId: AGENT })
		await expand()
		await userEvent.click(screen.getByRole('button', { name: /Move to Done/ }))
		expect(updateMutate).toHaveBeenCalledWith({ id: ID, data: { status: 'done', chat: CARD } })
	})

	it('has no next-phase button on the last status', async () => {
		useObject.mockReturnValue({ data: objectRow({ status: 'done' }) })
		renderCard({ conversationId: CHAT, agentId: AGENT })
		await expand()
		expect(screen.queryByRole('button', { name: /Move to/ })).not.toBeInTheDocument()
	})

	it('puts Open in the header, above the text', async () => {
		useObject.mockReturnValue({ data: objectRow() })
		renderCard({ conversationId: CHAT, agentId: AGENT })
		await expand()
		const open = screen.getByRole('link', { name: /Open/ })
		const text = screen.getByText(/tillykke med fusionen/)
		expect(open.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
	})

	it('starts contracted with the title only, and the top toggles the text', async () => {
		useObject.mockReturnValue({ data: objectRow({ type: 'insight' }) })
		renderCard({ conversationId: CHAT, agentId: AGENT })
		expect(screen.getByText('LinkedIn note to Catja')).toBeInTheDocument()
		expect(screen.queryByText(/tillykke med fusionen/)).not.toBeInTheDocument()
		expect(screen.queryByRole('button', { name: /Move to/ })).not.toBeInTheDocument()
		await expand()
		expect(screen.getByText(/tillykke med fusionen/)).toBeInTheDocument()
		await userEvent.click(screen.getByText('LinkedIn note to Catja'))
		expect(screen.queryByText(/tillykke med fusionen/)).not.toBeInTheDocument()
	})

	it('does not toggle when the status menu or Open is used', async () => {
		useObject.mockReturnValue({ data: objectRow() })
		renderCard({ conversationId: CHAT, agentId: AGENT })
		await expand()
		await userEvent.selectOptions(screen.getByLabelText('Status'), 'done')
		await userEvent.click(screen.getByRole('link', { name: /Open/ }))
		expect(screen.getByText(/tillykke med fusionen/)).toBeInTheDocument()
	})

	it('shows the status as a plain chip, with no menu, while contracted', async () => {
		useObject.mockReturnValue({ data: objectRow() })
		renderCard({ conversationId: CHAT, agentId: AGENT })
		// A task starts folded.
		expect(screen.queryByLabelText('Status')).not.toBeInTheDocument()
		expect(screen.getByText('In review', { selector: 'span' })).toBeInTheDocument()
		expect(screen.getByRole('img', { name: 'Status in review' })).toBeInTheDocument()
		await expand()
		expect(screen.getByLabelText('Status')).toBeInTheDocument()
	})

	it('does nothing when the chosen status is the current one', async () => {
		useObject.mockReturnValue({ data: objectRow() })
		renderCard({ conversationId: CHAT, agentId: AGENT })
		await expand()
		await userEvent.selectOptions(screen.getByLabelText('Status'), 'in_review')
		expect(updateMutate).not.toHaveBeenCalled()
	})

	describe('a draft an integration can deliver', () => {
		const preview = (overrides: Record<string, unknown> = {}) => ({
			kind: 'email',
			label: 'Email',
			provider: 'gmail',
			recipients: [{ role: 'to', name: 'Torben Hertel', address: 'th@danfoss.com' }],
			subject: 'Dokumenter efter demoen',
			details: [],
			body: 'Hej Torben, her er dokumenterne.',
			maxLength: null,
			missing: [],
			warnings: [],
			content_hash: 'hash-1',
			delivery: { state: 'draft', at: null },
			...overrides,
		})
		const draft = (
			previewOverrides: Record<string, unknown> = {},
			row: Record<string, unknown> = {},
		) =>
			objectRow({
				title: 'Follow up with Torben',
				content: 'Hej Torben, her er dokumenterne.',
				preview: preview(previewOverrides),
				...row,
			})
		const expandDraft = async () => {
			if (screen.queryByRole('button', { name: 'Expand preview' })) {
				await userEvent.click(screen.getByText('Follow up with Torben'))
			}
		}

		it('says what kind of message it is, not that it is a task', () => {
			useObject.mockReturnValue({ data: draft() })
			renderCard()
			expect(screen.getByText('Email:')).toBeInTheDocument()
			expect(screen.queryByText('task')).not.toBeInTheDocument()
		})

		it('shows who it goes to and the subject above the text', async () => {
			useObject.mockReturnValue({ data: draft() })
			renderCard()
			await expandDraft()
			expect(screen.getByText('Torben Hertel <th@danfoss.com>')).toBeInTheDocument()
			expect(screen.getByText('Dokumenter efter demoen')).toBeInTheDocument()
		})

		it('does not offer the box on a card that has no agent to tell', async () => {
			useObject.mockReturnValue({ data: draft() })
			renderCard()
			await expandDraft()
			expect(screen.queryByRole('textbox', { name: 'Edit the text' })).toBeNull()
		})

		it('cannot be approved from a card that has no agent to tell', async () => {
			useObject.mockReturnValue({ data: draft() })
			renderCard()
			await expandDraft()
			expect(screen.getByRole('button', { name: 'Approve draft' })).toBeDisabled()
			expect(approveMutate).not.toHaveBeenCalled()
		})

		it('shows that it is approved, and that it has been sent, instead of the button', async () => {
			for (const [state, label] of [
				['approved', 'Sending…'],
				['sent', 'Sent'],
			] as const) {
				useObject.mockReturnValue({ data: draft({ delivery: { state, at: null } }) })
				const { unmount } = renderCard()
				await expandDraft()
				expect(screen.getAllByText(new RegExp(`^${label}`)).length).toBeGreaterThan(0)
				expect(screen.queryByRole('button', { name: 'Approve draft' })).not.toBeInTheDocument()
				unmount()
			}
		})

		it('shows only the post of a LinkedIn post that carries a header, and no provider id', async () => {
			useObject.mockReturnValue({
				data: draft(
					{
						kind: 'linkedin_post',
						label: 'LinkedIn post',
						recipients: [],
						subject: null,
						details: [{ label: 'Posting as', value: 'sebk_personal' }],
						body: 'Most agent demos fail on the handoff.',
					},
					{
						content:
							'Account: sebk_personal\n\n--- POST ---\nMost agent demos fail on the handoff.\n\n--- MEDIA ---\nnone',
					},
				),
			})
			renderCard({ conversationId: CHAT, agentId: AGENT })
			expect(screen.getByText('LinkedIn post')).toBeInTheDocument()
			await expandDraft()
			expect(screen.getByText('Most agent demos fail on the handoff.')).toBeInTheDocument()
			expect(screen.queryByText('sebk_personal')).not.toBeInTheDocument()
			expect(screen.queryByText(/--- POST ---/)).not.toBeInTheDocument()
		})
	})

	describe('a draft longer than the clamp', () => {
		const CLAMP = 304
		let heights: { scroll: number }
		// The clock the card reads, moved by hand so a test can wait out the guard without waiting.
		let now: number
		const advance = (ms: number) => {
			now += ms
		}
		const longDraft = (hash = 'hash-1') =>
			objectRow({
				title: 'Follow up with Torben',
				content: 'Hej Torben, her er dokumenterne.',
				preview: {
					...DRAFT_PREVIEW,
					body: 'Hej Torben, her er dokumenterne.',
					content_hash: hash,
				},
			})
		// A draft starts open; only click when it has been folded.
		const expandDraft = async () => {
			if (screen.queryByRole('button', { name: 'Expand preview' })) {
				await userEvent.click(screen.getByText('Follow up with Torben'))
			}
		}
		const approveButton = () => screen.getByRole('button', { name: 'Approve draft' })
		const readButton = () => screen.getByRole('button', { name: 'Read full draft to approve' })

		// jsdom has no layout: say how tall the text is against the clamp.
		beforeEach(() => {
			heights = { scroll: CLAMP + 200 }
			vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(
				() => heights.scroll,
			)
			vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(CLAMP)
			now = 1_000_000
			vi.spyOn(Date, 'now').mockImplementation(() => now)
		})
		afterEach(() => vi.restoreAllMocks())

		it('keeps no scroll box around the text', async () => {
			useObject.mockReturnValue({ data: longDraft() })
			const { container } = renderCard({ conversationId: CHAT, agentId: AGENT })
			await expandDraft()
			expect(container.querySelector('.overflow-y-auto')).toBeNull()
		})
	})

	describe('one look for a draft text', () => {
		const CLAMP = 240
		const TEXT = 'Hej Torben,\n\n**her** er dokumenterne.\nMvh Sebastian'
		// What the text box and the read only box both draw, so they cannot drift apart.
		const BOX = [
			'min-h-24',
			'w-full',
			'rounded-md',
			'border',
			'border-control',
			'bg-background',
			'px-3',
			'py-2',
			'text-base',
			'leading-[1.55]',
			'md:text-sm',
		]
		const draft = (previewOverrides: Record<string, unknown> = {}) =>
			objectRow({
				title: 'Follow up with Torben',
				content: TEXT,
				preview: { ...DRAFT_PREVIEW, body: TEXT, content_hash: 'hash-1', ...previewOverrides },
			})
		const readOnlyBox = (container: HTMLElement) =>
			container.querySelector<HTMLElement>('[data-draft-box="read-only"]')
		const editBox = (container: HTMLElement) =>
			container.querySelector<HTMLElement>('[data-draft-box="edit"]')
		const expectBoxClasses = (el: HTMLElement | null) => {
			expect(el).not.toBeNull()
			for (const name of BOX) expect(el?.classList.contains(name), name).toBe(true)
		}

		beforeEach(() => {
			vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(CLAMP + 200)
			vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(CLAMP)
		})
		afterEach(() => vi.restoreAllMocks())

		it('draws a draft that cannot be edited here in the same box, raw, with no fade once open', async () => {
			// No chat to tell, so the text is never a text box.
			useObject.mockReturnValue({ data: draft() })
			const { container } = renderCard()
			expectBoxClasses(readOnlyBox(container))
			expect(editBox(container)).toBeNull()
			await userEvent.click(screen.getByRole('button', { name: 'Show all' }))
			expectBoxClasses(readOnlyBox(container))
			expect(readOnlyBox(container)?.firstElementChild?.textContent).toBe(TEXT)
			expect(readOnlyBox(container)?.firstElementChild?.classList.contains('max-h-[12lh]')).toBe(
				false,
			)
			expect(container.querySelector('[data-draft-box-fade]')).toBeNull()
		})
	})

	describe('Show in panel', () => {
		it('is not offered without a panel to show it in', () => {
			useObject.mockReturnValue({ data: objectRow() })
			renderCard()
			expect(screen.queryByRole('button', { name: 'Show in panel' })).not.toBeInTheDocument()
		})

		it('asks the panel to show the object, without toggling the card', async () => {
			useObject.mockReturnValue({ data: objectRow({ type: 'insight' }) })
			const openLinked = vi.fn()
			render(
				<LinkedPanelContext.Provider value={{ openLinked }}>
					<LinkedObjectCard workspaceId={WS} objectId={ID} />
				</LinkedPanelContext.Provider>,
			)
			await userEvent.click(screen.getByRole('button', { name: 'Show in panel' }))
			expect(openLinked).toHaveBeenCalledWith({ kind: 'object', id: ID })
			expect(screen.queryByText(/tillykke med fusionen/)).not.toBeInTheDocument()
		})
	})
})

describe('LinkedCardOrLink', () => {
	const FILE = '5e0c0f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6'
	const link = <a href="/x">the original link</a>
	// A reference card starts folded; open it to test what is inside.
	const renderObject = () => {
		const view = render(
			<LinkedCardOrLink workspaceId={WS} target={{ kind: 'object', id: ID }} fallback={link} />,
		)
		unfoldCards()
		return view
	}

	beforeEach(() => {
		useObject.mockReset()
		useFiles.mockReset()
		useFiles.mockReturnValue({ data: undefined })
	})

	it('shows a skeleton while the object loads, and says the object was deleted when it is missing or elsewhere', () => {
		useObject.mockReturnValue({ data: undefined, isLoading: true })
		const loading = renderObject()
		expect(loading.container.querySelector('[aria-busy="true"]')).not.toBeNull()
		loading.unmount()
		for (const result of [
			{ data: undefined, isLoading: false },
			{ data: objectRow({ workspaceId: 'other' }), isLoading: false },
		]) {
			useObject.mockReturnValue(result)
			const { unmount } = renderObject()
			expect(screen.getByText('This item was deleted')).toBeInTheDocument()
			expect(screen.queryByText('the original link')).not.toBeInTheDocument()
			unmount()
		}
	})

	it('draws a contact as a reference card: type, status, title, text and owner', () => {
		useObject.mockReturnValue({
			data: objectRow({
				type: 'contact',
				title: 'Ship the card',
				status: 'in_review',
				content: '## Plan\n\nDo **the thing** with [a link](https://x.test).',
				driver: 'actor-1',
				updatedAt: new Date().toISOString(),
				active_session_state: 'running',
			}),
			isLoading: false,
		})
		renderObject()
		const card = screen.getByRole('link')
		expect(card).toHaveTextContent('Ship the card')
		expect(card).toHaveTextContent('Plan Do the thing with a link.')
		expect(card).toHaveTextContent('Developer')
		expect(card).toHaveTextContent('Working now')
		expect(screen.queryByText('the original link')).not.toBeInTheDocument()
	})

	it('draws an event with text alone on its own line as a card with its text, with no Approve', () => {
		useObject.mockReturnValue({ data: objectRow({ type: 'event' }), isLoading: false })
		renderObject()
		expect(screen.queryByText('the original link')).not.toBeInTheDocument()
		expect(screen.queryByRole('button', { name: /approve/i })).not.toBeInTheDocument()
	})

	it('draws a task with text alone on its own line as a folded card that opens to its text, with no Approve', async () => {
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		renderObject()
		expect(screen.queryByText('the original link')).not.toBeInTheDocument()
		expect(screen.getByText('LinkedIn note to Catja')).toBeInTheDocument()
		expect(screen.queryByText(/tillykke med fusionen/)).not.toBeInTheDocument()
		await userEvent.click(screen.getByText('LinkedIn note to Catja'))
		expect(screen.getByText(/tillykke med fusionen/)).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: /Approve/ })).not.toBeInTheDocument()
	})

	it('keeps a task in a list as the link', () => {
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		render(
			<LinkedCardOrLink
				workspaceId={WS}
				target={{ kind: 'object', id: ID }}
				fallback={link}
				inList
			/>,
		)
		expect(screen.getByText('the original link')).toBeInTheDocument()
		expect(screen.queryByText(/tillykke med fusionen/)).not.toBeInTheDocument()
	})

	it('draws nothing for a task under a sentence', () => {
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		const { container } = render(
			<LinkedCardOrLink
				workspaceId={WS}
				target={{ kind: 'object', id: ID }}
				fallback={link}
				after
			/>,
		)
		expect(container).toBeEmptyDOMElement()
	})

	it('keeps the reference card for a task outside chat, in a comment', () => {
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		render(
			<LinkedCardOrLink
				workspaceId={WS}
				target={{ kind: 'object', id: ID }}
				fallback={link}
				draftsAndFiles={false}
			/>,
		)
		unfoldCards()
		expect(screen.queryByText('the original link')).not.toBeInTheDocument()
		expect(screen.getByRole('link')).toHaveTextContent('LinkedIn note to Catja')
		expect(screen.queryByRole('button', { name: 'Copy the text' })).not.toBeInTheDocument()
	})

	it('copies the text of a task from the card', async () => {
		const writeText = vi.fn().mockResolvedValue(undefined)
		Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
		useObject.mockReturnValue({ data: objectRow(), isLoading: false })
		renderObject()
		await userEvent.click(screen.getByText('LinkedIn note to Catja'))
		await userEvent.click(screen.getByRole('button', { name: 'Copy the text' }))
		expect(writeText).toHaveBeenCalledWith('Hej Catja, tillykke med fusionen.')
	})

	it('says Unassigned, and leaves out the text row and Working now, when there is nothing to show', () => {
		useObject.mockReturnValue({
			data: objectRow({ content: null, driver: null, active_session_state: null }),
			isLoading: false,
		})
		renderObject()
		const card = screen.getByRole('link')
		expect(card).toHaveTextContent('Unassigned')
		expect(card).not.toHaveTextContent('Working now')
	})

	it('keeps the link of a list item unless the object is a draft', () => {
		useObject.mockReturnValue({ data: objectRow({ type: 'insight' }), isLoading: false })
		render(
			<LinkedCardOrLink
				workspaceId={WS}
				target={{ kind: 'object', id: ID }}
				fallback={link}
				inList
			/>,
		)
		expect(screen.getByText('the original link')).toBeInTheDocument()
	})

	it('replaces the link by the approval card for a draft, in a paragraph or a list', () => {
		useObject.mockReturnValue({ data: objectRow({ preview: DRAFT_PREVIEW }) })
		renderObject()
		expect(screen.queryByText('the original link')).not.toBeInTheDocument()
		expect(screen.getByText('LinkedIn note to Catja')).toBeInTheDocument()
	})

	it('keeps the plain link for a draft outside chat, with no approval card', () => {
		useObject.mockReturnValue({ data: objectRow({ preview: DRAFT_PREVIEW }) })
		render(
			<LinkedCardOrLink
				workspaceId={WS}
				target={{ kind: 'object', id: ID }}
				fallback={link}
				draftsAndFiles={false}
			/>,
		)
		expect(screen.getByText('the original link')).toBeInTheDocument()
		expect(screen.queryByText('LinkedIn note to Catja')).not.toBeInTheDocument()
	})

	it('outsideChatLinkedCards names the mode, leaves drafts and files plain and uses the shared renderers', () => {
		const full = outsideChatLinkedCards(WS, 'full')
		const chips = outsideChatLinkedCards(WS, 'chips')
		expect(full).toMatchObject({ workspaceId: WS, mode: 'full', draftsAndFiles: false })
		expect(chips.mode).toBe('chips')
		expect(chips.renderCard).toBe(full.renderCard)
		expect(chips.renderChip).toBe(full.renderChip)
	})

	it('keeps the link for a file that is loading or not previewable, and replaces it for a page', () => {
		const file = (
			<LinkedCardOrLink workspaceId={WS} target={{ kind: 'file', id: FILE }} fallback={link} />
		)
		for (const data of [
			undefined,
			[{ id: FILE, name: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 1 }],
		]) {
			useFiles.mockReturnValue({ data })
			const { unmount } = render(file)
			expect(screen.getByText('the original link')).toBeInTheDocument()
			unmount()
		}
		useFiles.mockReturnValue({
			data: [{ id: FILE, name: 'page.html', mimeType: 'text/html', sizeBytes: 1 }],
		})
		render(file)
		expect(screen.queryByText('the original link')).not.toBeInTheDocument()
		expect(screen.getByTestId('file-preview')).toBeInTheDocument()
	})
})

describe('LinkedObjectCard folded cards', () => {
	beforeEach(() => {
		useObject.mockReset()
		sendMutate.mockReset()
		chatMessages.mockReset()
	})

	it('starts a task as one folded row with the driver, and opens on one tap', async () => {
		useObject.mockReturnValue({ data: objectRow({ driver: 'actor-1' }) })
		renderCard({ conversationId: CHAT, agentId: AGENT })
		expect(screen.getByRole('button', { name: 'Expand preview' })).toBeInTheDocument()
		expect(screen.getByText('LinkedIn note to Catja')).toBeInTheDocument()
		expect(screen.queryByText(/tillykke med fusionen/)).not.toBeInTheDocument()
		await userEvent.click(screen.getByText('LinkedIn note to Catja'))
		expect(screen.getByText(/tillykke med fusionen/)).toBeInTheDocument()
		// Open: the quiet line above the title names who has it.
		expect(screen.getByText('Driver Developer')).toBeInTheDocument()
	})

	it('keeps a draft that waits for Approve open as the draft card', () => {
		useObject.mockReturnValue({ data: objectRow({ preview: DRAFT_PREVIEW }) })
		renderCard({ conversationId: CHAT, agentId: AGENT })
		expect(screen.getByRole('button', { name: 'Send email' })).toBeInTheDocument()
	})

	it('shows an approved draft as Sending... on the Send button, with both buttons disabled', () => {
		useObject.mockReturnValue({
			data: objectRow({
				preview: { ...DRAFT_PREVIEW, delivery: { state: 'approved', at: '2026-12-02T12:32:00Z' } },
			}),
		})
		renderCard({ conversationId: CHAT, agentId: AGENT })
		expect(screen.getByRole('button', { name: 'Sending...' })).toBeDisabled()
		expect(screen.queryByRole('button', { name: 'Send email' })).not.toBeInTheDocument()
	})

	it('folds a sent draft into one Sent at line with its time', () => {
		useObject.mockReturnValue({
			data: objectRow({
				preview: { ...DRAFT_PREVIEW, delivery: { state: 'sent', at: '2026-12-02T12:33:00Z' } },
			}),
		})
		renderCard({ conversationId: CHAT, agentId: AGENT })
		expect(screen.getByText(/^Sent at /)).toBeInTheDocument()
	})
})

// The draft card: one card, the text as sent, Edit in place.
describe('LinkedObjectCard as a draft card', () => {
	const preview = (overrides: Record<string, unknown> = {}) => ({
		...DRAFT_PREVIEW,
		recipients: [{ role: 'to', name: 'Catja Lund', address: 'catja@example.com' }],
		...overrides,
	})
	const draftCard = (
		overrides: Record<string, unknown> = {},
		extra: Record<string, unknown> = {},
	) => {
		useObject.mockReturnValue({
			data: objectRow({
				content: 'Hej Catja, tillykke med fusionen.',
				preview: preview(overrides),
				...extra,
			}),
		})
		return renderCard({ conversationId: CHAT, agentId: 'actor-1' })
	}

	beforeEach(() => {
		useObject.mockReset()
		approveMutate.mockReset()
		sendMutate.mockReset()
		sendPending = false
		approveError = null
		chatMessages.mockReset()
		chatMessages.mockReturnValue({ pages: [{ messages: [] }] })
		clearDraftEdit(ID)
	})
	afterEach(() => {
		clearDraftEdit(ID)
	})

	it('asks what goes out and to whom, with the rule sentence under it', () => {
		draftCard()
		expect(screen.getByText('Send this email to Catja Lund?')).toBeInTheDocument()
		expect(
			screen.getByText('Sending something to other people always asks you first.'),
		).toBeInTheDocument()
	})

	it('words the title for each action and leaves the name out when there is no recipient', () => {
		const { unmount } = draftCard({ recipients: [], missing: ['To'] })
		expect(screen.getByText('Send this email?')).toBeInTheDocument()
		unmount()
		const post = draftCard({ kind: 'linkedin_post', label: 'LinkedIn post', recipients: [] })
		expect(screen.getByText('Approve this LinkedIn post?')).toBeInTheDocument()
		post.unmount()
		draftCard({
			kind: 'slack_message',
			label: 'Slack message',
			recipients: [],
			details: [{ label: 'Channel', value: '#general' }],
		})
		expect(screen.getByText('Send this message to #general?')).toBeInTheDocument()
	})

	it("is one card: the text as sent, Copy, Don't send, Edit and a Send button named for the channel, no option rows", () => {
		draftCard()
		expect(screen.getByText('Hej Catja, tillykke med fusionen.')).toBeInTheDocument()
		expect(screen.getByText('Catja Lund <catja@example.com>')).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'Skip' })).not.toBeInTheDocument()
		for (const name of ['Copy', "Don't send", 'Edit', 'Send email']) {
			expect(screen.getByRole('button', { name: new RegExp(name) })).toBeInTheDocument()
		}
		expect(screen.queryByRole('button', { name: /Approve draft/ })).not.toBeInTheDocument()
		expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
	})

	it('names the send button for LinkedIn and Slack', () => {
		const { unmount } = draftCard({ kind: 'linkedin_post', label: 'LinkedIn post' })
		expect(screen.getByRole('button', { name: 'Approve post' })).toBeInTheDocument()
		unmount()
		draftCard({ kind: 'slack_message', label: 'Slack message' })
		expect(screen.getByRole('button', { name: 'Send message' })).toBeInTheDocument()
	})

	it('sends with the preview it showed and tells the chat', async () => {
		draftCard()
		await userEvent.click(screen.getByRole('button', { name: 'Send email' }))
		expect(approveMutate).toHaveBeenCalledWith({
			...approvedAs('hash-0'),
			chat: { conversation_id: CHAT, agent_id: 'actor-1' },
		})
	})

	it('edits in the same frame: Edit opens a text box, Done returns with an Edited tag and Undo changes', async () => {
		draftCard()
		await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
		const box = await screen.findByRole('textbox', { name: 'Edit the text' })
		await userEvent.type(box, ' Tak!')
		await userEvent.click(screen.getByRole('button', { name: 'Done' }))
		expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
		expect(screen.getByText('Edited')).toBeInTheDocument()
		expect(screen.getByText(/Tak!/)).toBeInTheDocument()
		await userEvent.click(screen.getByRole('button', { name: 'Undo changes' }))
		expect(getDraftEdit(ID)).toBeUndefined()
		expect(screen.queryByText('Edited')).not.toBeInTheDocument()
	})

	it('edits a post right on its card: tap the text, type, and the limit counts as you type', async () => {
		draftCard({
			kind: 'instagram_post',
			label: 'Instagram post',
			recipients: [],
			maxLength: 40,
		})
		// The text is the control: no separate editor, and the post card stays around it.
		const tap = screen.getByRole('button', { name: 'Edit the post text' })
		expect(document.querySelector('[data-social-post="instagram"]')).not.toBeNull()
		await userEvent.click(tap)
		const box = await screen.findByRole('textbox', { name: 'Edit the text' })
		expect(box).toHaveFocus()
		expect(document.querySelector('[data-social-post="instagram"]')).not.toBeNull()
		expect(screen.getByText('33 / 40')).toBeInTheDocument()
		await userEvent.type(box, ' Mere tekst end der er plads til.')
		expect(screen.getByText(/\/ 40$/)).toHaveClass('text-destructive')
		// Over the network's limit the post cannot be approved, edited or not.
		expect(screen.getByRole('button', { name: 'Approve post' })).toBeDisabled()
		expect(screen.getByRole('alert')).toHaveTextContent(
			/^This is \d+ characters over the limit\. Shorten it to approve\.$/,
		)
	})

	it('words every post as an approval, with the rule line for its network', () => {
		const cases = [
			[
				'linkedin_post',
				'LinkedIn post',
				'Approve this LinkedIn post?',
				'Approving posts it to your LinkedIn profile as shown.',
			],
			[
				'instagram_post',
				'Instagram post',
				'Approve this Instagram post?',
				'Approving says this is final. You publish it yourself.',
			],
			[
				'facebook_post',
				'Facebook post',
				'Approve this Facebook post?',
				'Approving says this is final. You publish it yourself.',
			],
		] as const
		for (const [kind, label, title, rule] of cases) {
			const { unmount } = draftCard({ kind, label, recipients: [] })
			expect(screen.getByText(title)).toBeInTheDocument()
			expect(screen.getByText(rule)).toBeInTheDocument()
			expect(screen.getByRole('button', { name: 'Approve post' })).toBeInTheDocument()
			expect(screen.getByRole('button', { name: "Don't post" })).toBeInTheDocument()
			expect(screen.queryByText(/Send this|Don't send|Post to LinkedIn/)).not.toBeInTheDocument()
			unmount()
		}
	})

	it('puts the edit ring on the post text alone, not on the frame', async () => {
		const { container } = draftCard({
			kind: 'instagram_post',
			label: 'Instagram post',
			recipients: [],
		})
		await userEvent.click(screen.getByRole('button', { name: 'Edit the post text' }))
		await screen.findByRole('textbox', { name: 'Edit the text' })
		expect(container.querySelector('[data-draft-frame]')?.className).not.toContain('ring-2')
		expect(container.querySelector('[data-post-text-ring]')?.className).toContain('ring-2')
	})

	it('holds Approve and says why when an Instagram post has no picture', () => {
		draftCard({
			kind: 'instagram_post',
			label: 'Instagram post',
			recipients: [],
			missing: ['Picture'],
		})
		expect(screen.getByRole('alert')).toHaveTextContent(
			'No picture. Ask the agent to attach one before this can be approved.',
		)
		expect(screen.getByRole('button', { name: 'Approve post' })).toBeDisabled()
	})

	it('has no tap to edit on a draft that is not a post', () => {
		draftCard()
		expect(screen.queryByRole('button', { name: 'Edit the post text' })).not.toBeInTheDocument()
	})

	it('shows Slack as stored with To and As rows and the agent and workspace line under it', () => {
		draftCard({
			kind: 'slack_message',
			label: 'Slack message',
			recipients: [],
			subject: null,
			details: [{ label: 'Channel', value: '#general' }],
		})
		expect(screen.getByText('To')).toBeInTheDocument()
		expect(screen.getByText('#general')).toBeInTheDocument()
		expect(screen.getByText('As')).toBeInTheDocument()
		expect(screen.getAllByText(/Developer/).length).toBeGreaterThan(0)
	})

	it('leaves the From row out when the draft does not carry it, and draws it before Subject when it does', () => {
		const { unmount } = draftCard()
		expect(screen.queryByText('From')).not.toBeInTheDocument()
		unmount()
		draftCard({ details: [{ label: 'From', value: 'me@example.com' }] })
		const labels = screen.getAllByRole('term').map((t) => t.textContent)
		expect(labels.indexOf('From')).toBeLessThan(labels.indexOf('Subject'))
	})

	it('folds to one line when sent: Sent to the recipient at a time, with View email and no open card', () => {
		const { container } = draftCard({ delivery: { state: 'sent', at: '2026-12-02T09:30:00Z' } })
		expect(screen.getByText(/^Sent to Catja Lund at \d/)).toBeInTheDocument()
		// A paragraph would take the chat message's own text size and colour.
		expect(screen.getByText(/^Sent to Catja Lund/).closest('p')).toBeNull()
		expect(screen.getByRole('link', { name: 'View email' })).toBeInTheDocument()
		expect(container.querySelector('[data-draft-card]')).toBeNull()
		expect(screen.queryByRole('button', { name: 'Send email' })).not.toBeInTheDocument()
		expect(screen.queryByText('Hej Catja, tillykke med fusionen.')).not.toBeInTheDocument()
	})

	it('names the thing in View when it was a message or a post', () => {
		const { unmount } = draftCard({
			kind: 'linkedin_message',
			label: 'LinkedIn message',
			delivery: { state: 'sent', at: null },
		})
		expect(screen.getByRole('link', { name: 'View message' })).toBeInTheDocument()
		expect(screen.getByText('Sent to Catja Lund')).toBeInTheDocument()
		unmount()
		draftCard({
			kind: 'linkedin_post',
			label: 'LinkedIn post',
			recipients: [],
			delivery: { state: 'sent', at: null },
		})
		expect(screen.getByRole('link', { name: 'View post' })).toBeInTheDocument()
	})

	it('names the open card for screen readers with its title', () => {
		draftCard()
		expect(
			screen.getByRole('group', { name: 'Send this email to Catja Lund?' }),
		).toBeInTheDocument()
	})

	it('says posted, not sent, for a LinkedIn post all the way through', () => {
		const { unmount } = draftCard({
			kind: 'linkedin_post',
			label: 'LinkedIn post',
			recipients: [],
			delivery: { state: 'sent', at: '2026-12-02T09:30:00Z' },
		})
		expect(screen.getByText(/^Posted to LinkedIn at \d/)).toBeInTheDocument()
		unmount()
		chatMessages.mockReturnValue({
			pages: [
				{
					messages: [
						{
							actorId: 'me',
							content: SKIP_DRAFT_TEXT,
							createdAt: '2026-12-02T09:31:00Z',
							metadata: { context_objects: [{ id: ID }] },
						},
					],
				},
			],
		})
		const declined = draftCard({ kind: 'linkedin_post', label: 'LinkedIn post', recipients: [] })
		expect(screen.getByText(/^Not approved\. You declined at \d.*\.$/)).toBeInTheDocument()
		declined.unmount()
		chatMessages.mockReturnValue({ pages: [{ messages: [] }] })
		approveError = new Error('LinkedIn refused it')
		draftCard({ kind: 'linkedin_post', label: 'LinkedIn post', recipients: [] })
		expect(screen.getByRole('alert')).toHaveTextContent("Couldn't post to LinkedIn")
		expect(screen.getByRole('alert')).toHaveTextContent('LinkedIn refused it. Nothing was posted.')
	})

	it('disables both buttons and reads Sending... while the agent sends an approved draft', () => {
		draftCard({ delivery: { state: 'approved', at: null } })
		expect(screen.getByRole('button', { name: 'Sending...' })).toBeDisabled()
		expect(screen.getByRole('button', { name: "Don't send" })).toBeDisabled()
		expect(screen.queryByRole('button', { name: 'Send email' })).not.toBeInTheDocument()
	})

	it("replaces the card with Couldn't send the email, the cause and Try again, and keeps the text", async () => {
		approveError = new Error('Gmail refused it: the sign-in has expired')
		const { container } = draftCard()
		expect(container.querySelector('[data-draft-card]')).toBeNull()
		expect(screen.getByRole('alert')).toHaveTextContent("Couldn't send the email")
		expect(screen.getByRole('alert')).toHaveTextContent(
			'Gmail refused it: the sign-in has expired. Nothing was sent.',
		)
		await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
		expect(approveMutate).toHaveBeenCalled()
	})

	it('moves focus to the folded line when the card gives way to it', () => {
		const { rerender } = draftCard()
		expect(document.activeElement).toBe(document.body)
		useObject.mockReturnValue({
			data: objectRow({
				content: 'Hej Catja, tillykke med fusionen.',
				preview: preview({ delivery: { state: 'sent', at: null } }),
			}),
		})
		rerender(
			<LinkedObjectCard workspaceId={WS} objectId={ID} conversationId={CHAT} agentId="actor-1" />,
		)
		expect(document.activeElement).toBe(
			document.querySelector('[data-draft-card-folded]') as HTMLElement,
		)
	})

	it('does not take focus when it loads already folded', () => {
		draftCard({ delivery: { state: 'sent', at: null } })
		expect(document.activeElement).toBe(document.body)
	})

	it('cuts a long draft at two lines with Show full draft, and Hide draft cuts it again', async () => {
		vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(300)
		vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(40)
		const { container } = draftCard()
		expect(
			(container.querySelector('[data-draft-box="read-only"] > div') as HTMLElement | null)?.style
				.maxHeight,
		).toBe('2lh')
		await userEvent.click(screen.getByRole('button', { name: 'Show full draft' }))
		expect(screen.getByRole('button', { name: 'Hide draft' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Send email' })).toBeEnabled()
		await userEvent.click(screen.getByRole('button', { name: 'Hide draft' }))
		expect(screen.getByRole('button', { name: 'Show full draft' })).toBeInTheDocument()
		vi.restoreAllMocks()
	})

	it('disables Send with no recipient and says so', () => {
		draftCard({ recipients: [], missing: ['To'] })
		expect(screen.getByRole('button', { name: 'Send email' })).toBeDisabled()
		expect(screen.getByRole('alert')).toHaveTextContent('No recipient. Ask the agent')
	})

	it('says No recipient once: the To row reads it and the Missing line leaves out To', () => {
		draftCard({ recipients: [], missing: ['To'] })
		const to = screen.getAllByRole('term').find((t) => t.textContent === 'To')
		expect(to?.nextElementSibling).toHaveTextContent('No recipient')
		expect(screen.queryByText('Missing: To')).not.toBeInTheDocument()
	})

	it('keeps the Missing line for anything else that is missing', () => {
		draftCard({ missing: ['Subject'] })
		expect(screen.getByText('Missing: Subject')).toBeInTheDocument()
	})

	it('says nothing about Sending while a decline is being sent', () => {
		sendPending = true
		draftCard()
		expect(screen.queryByRole('button', { name: 'Sending...' })).not.toBeInTheDocument()
		expect(screen.getByRole('button', { name: "Don't send" })).toBeDisabled()
	})

	it('ends the cause with one full stop when the reason has its own', () => {
		approveError = new Error('Gmail refused.')
		draftCard()
		expect(screen.getByRole('alert')).toHaveTextContent('Gmail refused. Nothing was sent.')
		expect(screen.getByRole('alert').textContent).not.toContain('..')
	})

	it('draws the text bare inside the frame, and the frame takes the ring while editing', async () => {
		const { container } = draftCard()
		const frame = container.querySelector<HTMLElement>('[data-draft-frame]')
		const box = container.querySelector<HTMLElement>('[data-draft-box="read-only"]')
		expect(box?.className).not.toMatch(/border|min-h-24|px-3|bg-background/)
		expect(frame?.className).not.toContain('ring-2')
		await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
		const edit = await screen.findByRole('textbox', { name: 'Edit the text' })
		expect(edit.className).toMatch(/border-0/)
		expect(edit.className).not.toMatch(/min-h-24/)
		expect(container.querySelector<HTMLElement>('[data-draft-frame]')?.className).toContain(
			'ring-2',
		)
	})

	it('counts characters on LinkedIn and holds Send when over the limit', () => {
		draftCard({
			kind: 'linkedin_post',
			label: 'LinkedIn post',
			recipients: [],
			subject: null,
			maxLength: 10,
		})
		expect(screen.getByText('33 / 10')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Approve post' })).toBeDisabled()
	})

	it('folds to Not sent with the time once the person declined it', () => {
		chatMessages.mockReturnValue({
			pages: [
				{
					messages: [
						{
							actorId: 'me',
							content: SKIP_DRAFT_TEXT,
							createdAt: '2026-12-02T09:31:00Z',
							metadata: { context_objects: [{ id: ID }] },
						},
					],
				},
			],
		})
		const { container } = draftCard()
		expect(screen.getByText(/^Not sent\. You declined at \d.*\.$/)).toBeInTheDocument()
		expect(container.querySelector('[data-draft-card]')).toBeNull()
		expect(screen.queryByRole('link', { name: /^View/ })).not.toBeInTheDocument()
	})

	it('leaves the time out when the decline carries none', () => {
		chatMessages.mockReturnValue({
			pages: [
				{
					messages: [
						{
							actorId: 'me',
							content: SKIP_DRAFT_TEXT,
							metadata: { context_objects: [{ id: ID }] },
						},
					],
				},
			],
		})
		draftCard()
		expect(screen.getByText('Not sent. You declined.')).toBeInTheDocument()
	})
})
