import {
	WebLink,
	WebLinkCard,
	WebLinkChip,
	WebLinkContext,
	type WebLinkContextValue,
	WebLinkRemoved,
} from '@/components/chat/web-link'
import type { LinkPreview } from '@/lib/link-previews'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

const SENT = Date.parse('2026-12-03T10:00:00Z')
const URL = 'https://www.example.com/post'

const ready: LinkPreview = {
	url: URL,
	status: 'ready',
	title: 'A good post',
	description: 'What it says in a line.',
	image_url: '/files/post.png',
}

function context(patch: Partial<WebLinkContextValue> = {}): WebLinkContextValue {
	return {
		previews: [ready],
		sentAt: SENT,
		now: SENT + 1000,
		isSender: true,
		removedHere: new Set(),
		remove: vi.fn(),
		undo: vi.fn(),
		...patch,
	}
}

function within(value: WebLinkContextValue | null, ui: ReactNode) {
	return render(<WebLinkContext.Provider value={value}>{ui}</WebLinkContext.Provider>)
}

describe('WebLinkChip', () => {
	it('is a link in a new tab with the address cut and a name that says so', () => {
		render(<WebLinkChip href="https://example.com/a/very/long/path/that/keeps/going" />)
		const chip = screen.getByRole('link')
		expect(chip).toHaveAttribute('href', 'https://example.com/a/very/long/path/that/keeps/going')
		expect(chip).toHaveAttribute('target', '_blank')
		expect(chip).toHaveAttribute('rel', 'noopener noreferrer')
		expect(chip).toHaveAccessibleName(
			'https://example.com/a/very/long/path/that/keeps/going, opens in a new tab',
		)
		expect(chip.textContent).toBe('example.com/a/very/long/path…')
	})
})

describe('WebLinkCard', () => {
	it('shows the loading state with the domain already there, and is not a link', () => {
		within(context(), <WebLinkCard href={URL} preview={{ url: URL, status: 'pending' }} />)
		const status = screen.getByRole('status', { name: 'Loading link preview' })
		expect(status).toHaveTextContent('example.com')
		expect(screen.queryByRole('link')).toBeNull()
	})

	it('settles on no preview once a pending entry has waited six seconds', () => {
		within(
			context({ now: SENT + 6000 }),
			<WebLinkCard href={URL} preview={{ url: URL, status: 'pending' }} />,
		)
		expect(screen.queryByRole('status', { name: 'Loading link preview' })).toBeNull()
		expect(screen.getByRole('link')).toHaveAccessibleName(`Open ${URL}, opens in a new tab`)
	})

	it('shows the ready card as one link with title, summary, thumbnail and address', () => {
		const { container } = within(
			context({ isSender: false }),
			<WebLinkCard href={URL} preview={ready} />,
		)
		const link = screen.getByRole('link')
		expect(link).toHaveAttribute('href', URL)
		expect(link).toHaveAttribute('target', '_blank')
		expect(link).toHaveAccessibleName('Open A good post on example.com, opens in a new tab')
		expect(link).toHaveTextContent('example.com')
		expect(link).toHaveTextContent('A good post')
		expect(link).toHaveTextContent('What it says in a line.')
		expect(link).toHaveTextContent('www.example.com/post')
		expect(container.querySelector('img')).toHaveAttribute('src', '/files/post.png')
	})

	it('gives the text the full width when there is no image', () => {
		const { container } = within(
			context(),
			<WebLinkCard href={URL} preview={{ ...ready, image_url: null }} />,
		)
		expect(container.querySelector('img')).toBeNull()
		expect(screen.getByRole('link')).toHaveTextContent('A good post')
	})

	it('shows no preview as one row with the domain and the address, never an error', () => {
		within(context(), <WebLinkCard href={URL} preview={{ url: URL, status: 'none' }} />)
		const link = screen.getByRole('link')
		expect(link).toHaveAccessibleName(`Open ${URL}, opens in a new tab`)
		expect(link).toHaveTextContent('example.com')
		expect(link).toHaveTextContent('www.example.com/post')
		expect(screen.queryByText(/error|could not|failed/i)).toBeNull()
	})

	it('gives the sender a Remove preview button, outside the link', async () => {
		const value = context()
		within(value, <WebLinkCard href={URL} preview={ready} />)
		const button = screen.getByRole('button', { name: 'Remove preview' })
		expect(screen.getByRole('link')).not.toContainElement(button)
		await userEvent.click(button)
		expect(value.remove).toHaveBeenCalledWith(URL)
	})

	it('gives a reader who is not the sender no Remove button', () => {
		within(context({ isSender: false }), <WebLinkCard href={URL} preview={ready} />)
		expect(screen.queryByRole('button', { name: 'Remove preview' })).toBeNull()
	})
})

describe('WebLinkRemoved', () => {
	it('leaves the chip, says the preview was removed and undoes it', async () => {
		const value = context({ removedHere: new Set([URL]) })
		within(value, <WebLinkRemoved href={URL} />)
		expect(screen.getByRole('link')).toHaveAttribute('href', URL)
		expect(screen.getByText('Preview removed.')).toBeInTheDocument()
		await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
		expect(value.undo).toHaveBeenCalledWith(URL)
	})
})

describe('WebLink', () => {
	it('is a card for an address alone on its line that has an entry', () => {
		within(
			context(),
			<WebLink href={URL} alone words={false}>
				{URL}
			</WebLink>,
		)
		expect(screen.getByRole('link')).toHaveAccessibleName(
			'Open A good post on example.com, opens in a new tab',
		)
	})

	it('is a chip in a sentence, and when the message has no entry', () => {
		const { unmount } = within(
			context(),
			<WebLink href={URL} alone={false} words={false}>
				{URL}
			</WebLink>,
		)
		expect(screen.getByRole('link')).toHaveAccessibleName(`${URL}, opens in a new tab`)
		unmount()
		within(
			context({ previews: [] }),
			<WebLink href={URL} alone words={false}>
				{URL}
			</WebLink>,
		)
		expect(screen.getByRole('link')).toHaveAccessibleName(`${URL}, opens in a new tab`)
	})

	it('keeps the sender own words as words, with no card, even alone on a line', () => {
		within(
			context(),
			<WebLink href={URL} alone words>
				the docs
			</WebLink>,
		)
		const link = screen.getByRole('link', { name: 'the docs' })
		expect(link.className).toContain('text-brand')
		expect(link.className).toContain('underline')
		expect(link).toHaveAttribute('target', '_blank')
	})

	it('is a chip when the sender removed the preview', () => {
		within(
			context({ previews: [{ ...ready, status: 'removed' }] }),
			<WebLink href={URL} alone words={false}>
				{URL}
			</WebLink>,
		)
		expect(screen.getByRole('link')).toHaveAccessibleName(`${URL}, opens in a new tab`)
	})
})
