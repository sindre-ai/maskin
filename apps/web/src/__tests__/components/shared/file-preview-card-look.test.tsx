import { FilePreview } from '@/components/shared/file-preview'
import type { FileDetail } from '@/lib/api'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

const useFileMock = vi.fn()
vi.mock('@/hooks/use-files', () => ({
	useFile: (...args: unknown[]) => useFileMock(...args),
	useFiles: () => ({ data: undefined }),
}))
let cardLook = true
vi.mock('@/hooks/use-feature-flag', () => ({
	useFeatureFlag: (id: string) => id === 'chat-card-look' && cardLook,
}))
const attachers = vi.fn()
vi.mock('@/hooks/use-attaching-objects', () => ({
	useAttachingObjects: () => ({ data: attachers() }),
}))
vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({ data: [{ id: 'actor-9', name: 'Strategist', type: 'agent' }] }),
}))

const WS = 'ws-1'
const ID = 'file-1'
const META = { name: 'notes.md', mimeType: 'text/markdown', sizeBytes: 900 }
const utf8 = (text: string) => btoa(unescape(encodeURIComponent(text)))

function detail(text: string): FileDetail {
	return {
		id: ID,
		workspaceId: WS,
		name: META.name,
		description: null,
		tags: [],
		mimeType: META.mimeType,
		sizeBytes: META.sizeBytes,
		storageKey: 'k',
		createdBy: 'actor-1',
		createdAt: new Date().toISOString(),
		updatedAt: new Date(Date.now() - 49 * 60_000).toISOString(),
		content: utf8(text),
		encoding: 'base64',
		url: 'http://x',
		annotations: [],
	}
}

function renderCard() {
	return render(<FilePreview workspaceId={WS} fileId={ID} meta={META} defaultExpanded />, {
		wrapper: TestWrapper,
	})
}

describe('FilePreview, page look (flag chat-card-look)', () => {
	beforeEach(() => {
		cardLook = true
		useFileMock.mockReset()
		attachers.mockReset()
		attachers.mockReturnValue([])
		useFileMock.mockReturnValue({ data: detail('# Title\n\nBody text.'), isError: false })
	})
	afterEach(() => vi.restoreAllMocks())

	it('draws the markdown body at the card size, without the old scroll box', () => {
		const { container } = renderCard()
		const prose = container.querySelector('.maskin-prose') as HTMLElement
		expect(prose.className).toContain('[&_h1]:text-[20px]!')
		expect(container.querySelector('[data-card-body]')).not.toBeNull()
		expect(container.querySelector('.max-h-80')).toBeNull()
	})

	it('has no divider under the header, only the outer hairline', () => {
		const { container } = renderCard()
		expect(container.querySelector('.border-b.border-border')).toBeNull()
		expect(container.querySelector('[data-linked-card]')?.className).toContain('border-border')
	})

	it('cuts a long body and opens and closes it with Show all and Show less', async () => {
		vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(900)
		vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(304)
		renderCard()
		await userEvent.click(screen.getByRole('button', { name: 'Show all' }))
		await userEvent.click(screen.getByRole('button', { name: 'Show less' }))
		expect(screen.getByRole('button', { name: 'Show all' })).toBeInTheDocument()
	})

	it('shows driver, what it is attached to and its age above the title, and skips what is missing', () => {
		attachers.mockReturnValue([
			{
				id: 'o1',
				title: 'Chat redesign',
				driverId: 'actor-9',
				archived: false,
				targetArchived: false,
			},
		])
		const { container, rerender } = renderCard()
		const line = container.querySelector('[data-card-properties]') as HTMLElement
		expect(line.textContent).toContain('Driver Strategist')
		expect(line.textContent).toContain('Attached to Chat redesign')
		expect(line.textContent).toContain('49m ago')

		// Attached to nothing: the age alone, no empty slots.
		attachers.mockReturnValue([])
		rerender(<FilePreview workspaceId={WS} fileId={ID} meta={META} defaultExpanded />)
		const alone = container.querySelector('[data-card-properties]') as HTMLElement
		expect(alone.textContent).toBe('49m ago')
	})

	it("keeps today's card with the flag off", () => {
		cardLook = false
		const { container } = renderCard()
		expect(container.querySelector('.max-h-80')).not.toBeNull()
		expect(container.querySelector('.border-b.border-border')).not.toBeNull()
		expect(container.querySelector('[data-card-body]')).toBeNull()
		expect(container.querySelector('[data-card-properties]')).toBeNull()
	})

	it('keeps the error and too large states as they are', () => {
		useFileMock.mockReturnValue({ data: undefined, isError: true })
		const { unmount } = renderCard()
		expect(screen.getByRole('alert')).toHaveTextContent('Could not load this file.')
		unmount()
		useFileMock.mockReturnValue({ data: { ...detail('x'), sizeBytes: 2_000_000 }, isError: false })
		render(
			<FilePreview
				workspaceId={WS}
				fileId={ID}
				meta={{ ...META, sizeBytes: 2_000_000 }}
				defaultExpanded
			/>,
			{ wrapper: TestWrapper },
		)
		expect(screen.getByText(/too large to preview here/)).toBeInTheDocument()
	})
})
