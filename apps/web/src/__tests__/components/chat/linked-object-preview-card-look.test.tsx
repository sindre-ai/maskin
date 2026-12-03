import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

const useObject = vi.fn()
vi.mock('@/hooks/use-objects', () => ({
	useObject: (id: string) => useObject(id),
	useUpdateObject: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), error: null }),
}))
vi.mock('@/hooks/use-draft-editor', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/hooks/use-draft-editor')>()),
	useApproveDraft: () => ({ mutate: vi.fn(), isPending: false, error: null }),
}))
vi.mock('@/hooks/use-conversation', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/hooks/use-conversation')>()),
	useSendMessage: () => ({ mutate: vi.fn(), isPending: false }),
	useConversationMessages: () => ({ data: undefined }),
}))
vi.mock('@/lib/auth', () => ({ getStoredActor: () => ({ id: 'me', name: 'Me', type: 'human' }) }))
vi.mock('@/hooks/use-files', () => ({ useFiles: () => ({ data: undefined }) }))
vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({ data: [{ id: 'actor-1', name: 'Developer', type: 'agent' }] }),
}))
let cardLook = true
vi.mock('@/hooks/use-feature-flag', () => ({
	useFeatureFlag: (id: string) => id === 'chat-card-look' && cardLook,
}))
vi.mock('@/hooks/use-object-type-label', () => ({
	useObjectTypeLabel: () => (type: string) => type,
}))
vi.mock('@/lib/workspace-context', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/workspace-context')>()),
	useWorkspace: () => ({
		workspace: { settings: { statuses: { insight: ['new', 'done'] } } },
	}),
}))
vi.mock('@tanstack/react-router', () => ({
	Link: ({ children, className }: { children: React.ReactNode; className?: string }) => (
		<a href="/x" className={className}>
			{children}
		</a>
	),
}))

import { LinkedObjectCard } from '@/components/chat/linked-object-preview'

const ID = 'a7167fde-3f84-42ce-800d-2ba2362944ea'
const WS = 'ws-1'

function insight(overrides: Record<string, unknown> = {}) {
	return {
		id: ID,
		workspaceId: WS,
		type: 'insight',
		title: 'File preview looks flat',
		status: 'new',
		content: '# Heading\n\nSome words.',
		driver: 'actor-1',
		updatedAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
		metadata: { priority: 'P2' },
		...overrides,
	}
}

function renderCard() {
	return render(<LinkedObjectCard workspaceId={WS} objectId={ID} defaultExpanded />, {
		wrapper: TestWrapper,
	})
}

describe('LinkedObjectCard, page look (flag chat-card-look)', () => {
	beforeEach(() => {
		cardLook = true
		useObject.mockReset()
		useObject.mockReturnValue({ data: insight() })
	})
	afterEach(() => vi.restoreAllMocks())

	it('draws the opened body at the card size and keeps the status chip', () => {
		const { container } = renderCard()
		const prose = container.querySelector('.maskin-prose') as HTMLElement
		expect(prose.className).toContain('[&_h1]:text-[20px]!')
		expect(container.querySelector('[data-card-body]')).not.toBeNull()
		expect(screen.getByText('File preview looks flat')).toBeInTheDocument()
	})

	it('has no divider under the header, only the outer hairline', () => {
		const { container } = renderCard()
		expect(container.querySelector('.border-b.border-border')).toBeNull()
		expect(container.querySelector('[data-linked-card]')?.className).toContain('border-border')
	})

	it('shows a quiet line above the title with the driver and the age', () => {
		const { container } = renderCard()
		const line = container.querySelector('[data-card-properties]') as HTMLElement
		expect(line.textContent).toContain('Driver Developer')
		expect(line.textContent).toContain('3h ago')
		const title = screen.getByText('File preview looks flat')
		expect(line.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
	})

	it('leaves out a property the object does not hold', () => {
		useObject.mockReturnValue({ data: insight({ driver: null }) })
		const { container } = renderCard()
		const line = container.querySelector('[data-card-properties]') as HTMLElement
		expect(line.textContent).toBe('3h ago')

		useObject.mockReturnValue({ data: insight({ driver: null, updatedAt: null }) })
		const { container: bare } = renderCard()
		expect(bare.querySelectorAll('[data-card-properties]')).toHaveLength(0)
	})

	it('cuts a long body and opens and closes it with Show all and Show less', async () => {
		vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(900)
		vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(304)
		renderCard()
		await userEvent.click(screen.getByRole('button', { name: 'Show all' }))
		await userEvent.click(screen.getByRole('button', { name: 'Show less' }))
		expect(screen.getByRole('button', { name: 'Show all' })).toBeInTheDocument()
	})

	it("keeps today's card with the flag off", () => {
		cardLook = false
		const { container } = renderCard()
		expect(container.querySelector('[data-card-body]')).toBeNull()
		expect(container.querySelector('.border-b.border-border')).not.toBeNull()
		expect(container.querySelector('[data-card-properties]')).toBeNull()
		expect((container.querySelector('.maskin-prose') as HTMLElement).className).not.toContain(
			'[&_h1]:text-[20px]!',
		)
	})
})
