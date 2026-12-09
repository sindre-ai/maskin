import {
	PostMoreButton,
	SocialPostCard,
	isPostPreview,
	postNetworkOf,
	withoutMediaDetails,
} from '@/components/shared/social-post-card'
import type { ObjectPreview } from '@maskin/shared'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const useFile = vi.fn()
vi.mock('@/hooks/use-files', () => ({
	useFile: (...args: unknown[]) => useFile(...args),
}))

function buildPreview(overrides: Partial<ObjectPreview> = {}): ObjectPreview {
	return {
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
		...overrides,
	}
}

const slides = [1, 2, 3].map((n) => ({
	file_id: `file-${n}`,
	name: `slide-${n}.png`,
	mime_type: 'image/png',
}))

afterEach(() => {
	useFile.mockReset()
	localStorage.clear()
})

describe('postNetworkOf', () => {
	it('names the network of a post kind and nothing else', () => {
		expect(postNetworkOf('linkedin_post')).toBe('linkedin')
		expect(postNetworkOf('instagram_post')).toBe('instagram')
		expect(postNetworkOf('facebook_post')).toBe('facebook')
		expect(postNetworkOf('linkedin_message')).toBeNull()
		expect(isPostPreview(buildPreview({ kind: 'email' }))).toBe(false)
	})

	it('drops the lines the card draws itself (file ids, the account id), and no other', () => {
		const preview = buildPreview({
			details: [
				{ label: 'Posting as', value: 'a' },
				{ label: 'Images or video', value: 'id-1, id-2' },
				{ label: 'Scheduled', value: 'Mon' },
			],
		})
		expect(withoutMediaDetails(preview).details).toEqual([{ label: 'Scheduled', value: 'Mon' }])
	})

	it('leaves a missing picture to its own line, and keeps every other missing field', () => {
		const preview = buildPreview({ missing: ['Picture', 'Account'] })
		expect(withoutMediaDetails(preview).missing).toEqual(['Account'])
	})
})

describe('SocialPostCard', () => {
	it('draws the author the draft names, with initials, and the LinkedIn reaction bar', () => {
		render(
			<SocialPostCard
				workspaceId="ws"
				preview={buildPreview({ author: { name: 'Sebastian Krum', headline: 'Founder' } })}
			>
				<p>The post.</p>
			</SocialPostCard>,
		)
		expect(screen.getByLabelText('LinkedIn post preview')).toBeInTheDocument()
		expect(screen.getByText('Sebastian Krum')).toBeInTheDocument()
		expect(screen.getByText('Founder')).toBeInTheDocument()
		expect(screen.getByText('SK')).toBeInTheDocument()
		for (const label of ['Like', 'Comment', 'Repost', 'Send']) {
			expect(screen.getByText(label)).toBeInTheDocument()
		}
	})

	it('falls back to the person looking at it, never to a provider id', () => {
		localStorage.setItem('maskin-actor', JSON.stringify({ id: 'a1', name: 'Magnus Nod' }))
		render(
			<SocialPostCard workspaceId="ws" preview={buildPreview()}>
				<p>The post.</p>
			</SocialPostCard>,
		)
		expect(screen.getByText('Magnus Nod')).toBeInTheDocument()
		expect(screen.queryByText('sebk_personal')).not.toBeInTheDocument()
	})

	it('draws the Facebook skin with Share and no invented counts', () => {
		render(
			<SocialPostCard workspaceId="ws" preview={buildPreview({ kind: 'facebook_post' })}>
				<p>The post.</p>
			</SocialPostCard>,
		)
		expect(screen.getByLabelText('Facebook post preview')).toBeInTheDocument()
		expect(screen.getByText('Share')).toBeInTheDocument()
		expect(screen.queryByText('Repost')).not.toBeInTheDocument()
		expect(screen.queryByText(/\d+ (likes|comments)/i)).not.toBeInTheDocument()
	})

	it('puts the Instagram media before the caption', () => {
		useFile.mockReturnValue({
			data: { mimeType: 'image/png', encoding: 'base64', content: 'AAAA' },
			isError: false,
		})
		render(
			<SocialPostCard
				workspaceId="ws"
				preview={buildPreview({
					kind: 'instagram_post',
					media: [slides[0] as (typeof slides)[number]],
					author: { name: 'Maskin', headline: null },
				})}
			>
				<p>A caption.</p>
			</SocialPostCard>,
		)
		const image = screen.getByAltText('slide-1.png')
		const caption = screen.getByText('A caption.')
		expect(image.compareDocumentPosition(caption) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
	})

	it('puts the Instagram name on the same row as the caption, and gives the avatar a border', () => {
		const { container } = render(
			<SocialPostCard
				workspaceId="ws"
				preview={buildPreview({
					kind: 'instagram_post',
					author: { name: 'Maskin', headline: null },
				})}
			>
				<p>A caption.</p>
			</SocialPostCard>,
		)
		const row = container.querySelector('[data-post-text]') as HTMLElement
		expect(row).toHaveClass('flex')
		expect(row.querySelector('[data-post-caption-name]')).toHaveTextContent('Maskin')
		expect(row).toContainElement(screen.getByText('A caption.'))
		expect(container.querySelector('[data-post-avatar]')).toHaveClass('border')
	})

	it('shows a single image without a counter', () => {
		useFile.mockReturnValue({
			data: { mimeType: 'image/png', encoding: 'base64', content: 'AAAA' },
			isError: false,
		})
		render(
			<SocialPostCard
				workspaceId="ws"
				preview={buildPreview({ media: [slides[0] as (typeof slides)[number]] })}
			>
				<p>The post.</p>
			</SocialPostCard>,
		)
		expect(screen.getByAltText('slide-1.png')).toHaveAttribute('src', 'data:image/png;base64,AAAA')
		expect(screen.queryByText(/ \/ /)).not.toBeInTheDocument()
	})

	it('shows every slide of a carousel whole, with a counter and arrows', () => {
		useFile.mockReturnValue({
			data: { mimeType: 'image/png', encoding: 'base64', content: 'AAAA' },
			isError: false,
		})
		render(
			<SocialPostCard workspaceId="ws" preview={buildPreview({ media: slides })}>
				<p>The post.</p>
			</SocialPostCard>,
		)
		expect(screen.getByRole('group', { name: '3 slides' })).toBeInTheDocument()
		expect(screen.getAllByRole('img')).toHaveLength(3)
		for (const image of screen.getAllByRole('img'))
			expect(image.className).toContain('object-contain')
		expect(screen.getByText('1 / 3')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Next slide' })).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'Previous slide' })).not.toBeInTheDocument()
	})

	it('says so when a picture cannot be loaded', () => {
		useFile.mockReturnValue({ data: undefined, isError: true })
		render(
			<SocialPostCard
				workspaceId="ws"
				preview={buildPreview({ media: [slides[0] as (typeof slides)[number]] })}
			>
				<p>The post.</p>
			</SocialPostCard>,
		)
		expect(screen.getByRole('alert')).toHaveTextContent('Could not load slide-1.png.')
	})

	it('draws the caller text as it is, for a kind that is not a post', () => {
		render(
			<SocialPostCard workspaceId="ws" preview={buildPreview({ kind: 'email' })}>
				<p>Hello.</p>
			</SocialPostCard>,
		)
		expect(screen.getByText('Hello.')).toBeInTheDocument()
		expect(screen.queryByText('Like')).not.toBeInTheDocument()
	})
})

describe('PostMoreButton', () => {
	it('opens and closes the cut text', () => {
		const onClick = vi.fn()
		const { rerender } = render(<PostMoreButton open={false} onClick={onClick} />)
		fireEvent.click(screen.getByRole('button', { name: 'Show the full post' }))
		expect(onClick).toHaveBeenCalledTimes(1)
		expect(screen.getByText('…more')).toBeInTheDocument()
		rerender(<PostMoreButton open onClick={onClick} />)
		expect(screen.getByRole('button', { name: 'Show less of the post' })).toHaveAttribute(
			'aria-expanded',
			'true',
		)
	})
})
