import { ObjectDetailBody } from '@/components/objects/object-detail-body'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { buildObjectResponse } from '../../factories'

// MarkdownContent renders raw text so assertions read the fixture words directly.
vi.mock('@/components/shared/markdown-content', () => ({
	MarkdownContent: ({ content }: { content: string }) => <div>{content}</div>,
}))

// The card itself is covered by its own tests; here it only has to show its text.
vi.mock('@/components/shared/social-post-card', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/components/shared/social-post-card')>()),
	SocialPostCard: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

const POST_TEXT = 'The post text.'
const POST_BODY = `--- POST ---\n${POST_TEXT}`

function buildPostPreview(kind: string) {
	return {
		kind,
		label: 'Post',
		provider: 'p',
		recipients: [],
		subject: null,
		details: [],
		body: POST_TEXT,
		maxLength: 3000,
		missing: [],
		warnings: [],
		content_hash: 'h',
	}
}

describe('ObjectDetailBody', () => {
	it('renders object content markdown', () => {
		const object = buildObjectResponse({ content: '## Heading\n\nSome paragraph' })
		render(<ObjectDetailBody object={object} workspaceId="ws-1" />)
		expect(screen.getByText(/## Heading/)).toBeInTheDocument()
		expect(screen.getByText(/Some paragraph/)).toBeInTheDocument()
	})

	// Custom fields belong to the properties drawer's CUSTOM FIELDS section
	// (mockup 1447–1455) — the body carries the document, not the metadata.
	it('leaves custom fields to the properties drawer', () => {
		const object = buildObjectResponse({
			metadata: { priority: 'high', team: 'alpha', _hidden: 'secret' },
		})
		const { container } = render(<ObjectDetailBody object={object} workspaceId="ws-1" />)
		expect(screen.queryByText('priority')).not.toBeInTheDocument()
		expect(screen.queryByText('team')).not.toBeInTheDocument()
		expect(container.querySelector('dl')).toBeNull()
	})

	it('renders the document fold collapsed, expanding on click', async () => {
		const user = userEvent.setup()
		const object = buildObjectResponse({
			metadata: { _fold_title: 'Research notes', _fold_markdown: '# Notes\n\nBody text' },
		})
		render(<ObjectDetailBody object={object} workspaceId="ws-1" />)

		expect(screen.getByText('Research notes')).toBeInTheDocument()
		expect(screen.queryByText(/Body text/)).not.toBeInTheDocument()

		await user.click(screen.getByText('Research notes'))
		expect(screen.getByText(/Body text/)).toBeInTheDocument()
	})

	it('renders the evidence block when evidence quote is present', () => {
		const object = buildObjectResponse({
			metadata: { _evidence_quote: 'A source quote', _evidence_source: 'Slack #general' },
		})
		render(<ObjectDetailBody object={object} workspaceId="ws-1" />)

		expect(screen.getByText(/A source quote/)).toBeInTheDocument()
		expect(screen.getByText('Slack #general')).toBeInTheDocument()
	})

	describe.each(['linkedin_post', 'instagram_post', 'facebook_post'])('a %s item', (kind) => {
		it('shows the post once and keeps the body collapsed under Item notes', async () => {
			const user = userEvent.setup()
			const object = buildObjectResponse({
				content: POST_BODY,
				preview: buildPostPreview(kind),
			})
			render(<ObjectDetailBody object={object} workspaceId="ws-1" />)

			expect(screen.getAllByText(POST_TEXT)).toHaveLength(1)
			expect(screen.queryByText(/--- POST ---/)).not.toBeInTheDocument()

			await user.click(screen.getByText('Item notes'))
			expect(screen.getByText(/--- POST ---/)).toBeInTheDocument()
		})
	})

	it('shows the body as before when the item is not a post', () => {
		const object = buildObjectResponse({
			content: 'Plain body',
			preview: { ...buildPostPreview('email'), body: 'Plain body' },
		})
		render(<ObjectDetailBody object={object} workspaceId="ws-1" />)

		expect(screen.getByText('Plain body')).toBeInTheDocument()
		expect(screen.queryByText('Item notes')).not.toBeInTheDocument()
	})

	it('shows the body as before when a post item has no preview', () => {
		const object = buildObjectResponse({ content: POST_BODY, preview: null })
		render(<ObjectDetailBody object={object} workspaceId="ws-1" />)

		expect(screen.getByText(/--- POST ---/)).toBeInTheDocument()
		expect(screen.queryByText('Item notes')).not.toBeInTheDocument()
	})
})
