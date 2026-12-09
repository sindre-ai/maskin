import { DraftPreview } from '@/components/foryou/draft-preview'
import type { LatestMentionDecisionDraft } from '@/lib/api'
import { clearDraftEdit, setDraftEdit } from '@/lib/draft-edits'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

// The objects the text box reads. None by default, so a draft's text stays a plain read only text.
const loadedObjects = vi.hoisted(() => ({}) as Record<string, unknown>)
vi.mock('@/hooks/use-objects', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/hooks/use-objects')>()),
	useObject: (id: string) => ({ data: loadedObjects[id] }),
}))

vi.mock('@/components/shared/file-preview', () => ({
	FilePreview: ({
		fileId,
		meta,
		defaultExpanded,
	}: {
		fileId: string
		meta: { name: string; mimeType: string; sizeBytes: number }
		defaultExpanded?: boolean
	}) => (
		<div data-testid="file-preview" data-open={String(Boolean(defaultExpanded))}>
			{fileId}|{meta.name}|{meta.mimeType}|{meta.sizeBytes}
		</div>
	),
}))

const preview = {
	kind: 'linkedin_post',
	label: 'LinkedIn post',
	provider: 'linkedin-unipile',
	recipients: [],
	subject: null,
	details: [{ label: 'Posting as', value: 'sebk_personal' }],
	body: 'The post.',
	maxLength: 3000,
	missing: [],
	warnings: [],
	content_hash: 'h',
}

describe('DraftPreview', () => {
	it('shows the whole text with its label', () => {
		const draft: LatestMentionDecisionDraft = { label: 'Email to Hans', body: 'Hej Hans.' }
		render(<DraftPreview workspaceId="ws-1" draft={draft} />)
		expect(screen.getByRole('region', { name: 'Email to Hans' })).toBeInTheDocument()
		expect(screen.getByText('Hej Hans.')).toBeInTheDocument()
	})

	it('draws the author row, not the provider id, for a post', () => {
		render(
			<DraftPreview
				workspaceId="ws-1"
				draft={{ label: 'LinkedIn post', body: 'The post.', preview }}
			/>,
		)
		expect(screen.getByText('The post.')).toBeInTheDocument()
		expect(screen.queryByText('Posting as')).not.toBeInTheDocument()
		expect(screen.queryByText('sebk_personal')).not.toBeInTheDocument()
	})

	it('counts the post against its limit as it is edited, and says when it is over', () => {
		const draft: LatestMentionDecisionDraft = {
			object_id: 'obj-1',
			label: 'LinkedIn post',
			body: 'The post.',
			preview: { ...preview, maxLength: 12 },
		}
		// The text box reads the object, so the card needs a query client; no object loads here.
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		render(
			<QueryClientProvider client={client}>
				<DraftPreview workspaceId="ws-1" draft={draft} />
			</QueryClientProvider>,
		)
		expect(screen.getByText('9 / 12')).toBeInTheDocument()
		expect(screen.queryByRole('alert')).not.toBeInTheDocument()
		act(() => setDraftEdit('obj-1', 'The post, a little longer.'))
		expect(screen.getByText('26 / 12')).toBeInTheDocument()
		expect(screen.getByRole('alert')).toHaveTextContent(
			'This is 14 characters over the limit. Shorten it to approve.',
		)
		act(() => clearDraftEdit('obj-1'))
	})

	it('hints that the text can be clicked once the post can be edited, and not before', () => {
		const draft: LatestMentionDecisionDraft = {
			object_id: 'obj-2',
			label: 'LinkedIn post',
			body: 'The post.',
			preview,
		}
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		const view = render(
			<QueryClientProvider client={client}>
				<DraftPreview workspaceId="ws-1" draft={draft} />
			</QueryClientProvider>,
		)
		// The object has not loaded, so the text is not a box and nothing promises it is.
		expect(
			screen.queryByText('Click the text to change it. Nothing is saved until you approve.'),
		).not.toBeInTheDocument()
		loadedObjects['obj-2'] = {
			id: 'obj-2',
			workspaceId: 'ws-1',
			content: 'The post.',
			preview: { ...preview, body: 'The post.' },
		}
		view.rerender(
			<QueryClientProvider client={client}>
				<DraftPreview workspaceId="ws-1" draft={draft} />
			</QueryClientProvider>,
		)
		expect(
			screen.getByText('Click the text to change it. Nothing is saved until you approve.'),
		).toBeInTheDocument()
		expect(view.container.querySelector('[data-post-text-ring]')?.className).toContain(
			'focus-within:ring-2',
		)
	})

	it('says an Instagram post needs a picture before it can be approved', () => {
		render(
			<DraftPreview
				workspaceId="ws-1"
				draft={{
					label: 'Instagram post',
					body: 'The post.',
					preview: { ...preview, kind: 'instagram_post', missing: ['Picture'] },
				}}
			/>,
		)
		expect(screen.getByRole('alert')).toHaveTextContent(
			'No picture. Ask the agent to attach one before this can be approved.',
		)
	})

	it('shows nothing for a draft with no text and no file', () => {
		const { container } = render(<DraftPreview workspaceId="ws-1" draft={{ label: 'Draft' }} />)
		expect(container).toBeEmptyDOMElement()
	})

	it('shows a file the card is about, open, instead of text', () => {
		render(
			<DraftPreview
				workspaceId="ws-1"
				draft={{
					file_id: 'file-1',
					label: 'Launch page',
					file: { id: 'file-1', name: 'launch.html', mime_type: 'text/html', size_bytes: 900 },
				}}
			/>,
		)
		const card = screen.getByTestId('file-preview')
		expect(card).toHaveTextContent('file-1|launch.html|text/html|900')
		expect(card).toHaveAttribute('data-open', 'true')
	})
})
