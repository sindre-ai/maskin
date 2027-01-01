import {
	LinkPreviewContext,
	type LinkPreviewContextValue,
	WebLinkCard,
	WebLinkChip,
} from '@/components/chat/web-link-card'
import type { LinkPreview } from '@/lib/web-links'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const link = { address: 'https://example.com/a', domain: 'example.com' }
const ready: LinkPreview = {
	url: link.address,
	status: 'ready',
	title: 'A page about things',
	description: 'What it says.',
	image_url: '/files/pic.png',
}

function draw(value: LinkPreviewContextValue) {
	return render(
		<LinkPreviewContext.Provider value={value}>
			<WebLinkCard link={link} />
		</LinkPreviewContext.Provider>,
	)
}

beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(new Date('2026-12-03T10:00:00Z'))
})
afterEach(() => vi.useRealTimers())

describe('WebLinkCard', () => {
	it('is one link that opens a new tab, with the title, description and domain, and no address footer', () => {
		draw({ previews: [ready] })
		const card = screen.getByRole('link', {
			name: 'Open A page about things on example.com, opens in a new tab',
		})
		expect(card.getAttribute('href')).toBe(link.address)
		expect(card.getAttribute('target')).toBe('_blank')
		expect(card.getAttribute('rel')).toContain('noopener')
		expect(screen.getByText('What it says.')).toBeTruthy()
		expect(screen.queryByText('example.com/a')).toBeNull()
		expect(card.querySelector('img')?.getAttribute('src')).toBe('/files/pic.png')
	})

	it('draws a title only when that is all the page gave', () => {
		draw({ previews: [{ url: link.address, status: 'ready', title: 'Only a title' }] })
		expect(screen.getByText('Only a title')).toBeTruthy()
		expect(document.querySelector('img')).toBeNull()
	})

	it('shows the loading skeleton on a message sent a moment ago, then No preview after six seconds', () => {
		draw({ sentAt: Date.now() - 1000 })
		expect(screen.getByLabelText('Loading link preview')).toBeTruthy()
		expect(screen.queryByRole('link')).toBeNull()
		act(() => {
			vi.advanceTimersByTime(5100)
		})
		expect(screen.queryByLabelText('Loading link preview')).toBeNull()
		const row = screen.getByRole('link', {
			name: 'Open example.com/a, opens in a new tab',
		})
		expect(row.getAttribute('href')).toBe(link.address)
	})

	it('shows No preview at once for an old message, and when the page gave nothing', () => {
		const { unmount } = draw({ sentAt: Date.now() - 60_000 })
		expect(screen.queryByLabelText('Loading link preview')).toBeNull()
		expect(screen.getByRole('link', { name: /Open example.com\/a/ })).toBeTruthy()
		unmount()
		draw({ sentAt: Date.now() - 1000, previews: [{ url: link.address, status: 'none' }] })
		expect(screen.queryByLabelText('Loading link preview')).toBeNull()
		expect(screen.getByRole('link', { name: /Open example.com\/a/ })).toBeTruthy()
	})

	it('swaps the skeleton for the card when the preview arrives', () => {
		const { rerender } = draw({ sentAt: Date.now() - 500 })
		expect(screen.getByLabelText('Loading link preview')).toBeTruthy()
		rerender(
			<LinkPreviewContext.Provider value={{ sentAt: Date.now() - 500, previews: [ready] }}>
				<WebLinkCard link={link} />
			</LinkPreviewContext.Provider>,
		)
		expect(screen.queryByLabelText('Loading link preview')).toBeNull()
		expect(screen.getByText('A page about things')).toBeTruthy()
	})

	it('gives only the sender a Remove preview button', () => {
		const setStatus = vi.fn()
		const { unmount } = draw({ previews: [ready] })
		expect(screen.queryByRole('button', { name: 'Remove preview' })).toBeNull()
		unmount()
		draw({ previews: [ready], setStatus })
		fireEvent.click(screen.getByRole('button', { name: 'Remove preview' }))
		expect(setStatus).toHaveBeenCalledWith(link.address, 'removed')
	})

	it('is a chip once removed, with Undo for the sender and none for a reader', () => {
		const removed: LinkPreview = { ...ready, status: 'removed' }
		const setStatus = vi.fn()
		const { unmount } = draw({ previews: [removed], setStatus })
		expect(screen.getByRole('link', { name: 'example.com/a, opens in a new tab' })).toBeTruthy()
		expect(screen.getByText(/Preview removed\./)).toBeTruthy()
		fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
		expect(setStatus).toHaveBeenCalledWith(link.address, 'ready')
		unmount()
		draw({ previews: [removed] })
		expect(screen.queryByText(/Preview removed\./)).toBeNull()
		expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
	})
})

describe('WebLinkChip', () => {
	it('is the address without the scheme, cut at 30 characters, opening a new tab', () => {
		render(
			<WebLinkChip
				link={{
					address: 'https://example.com/a-very-long-path/that-keeps-going',
					domain: 'example.com',
				}}
			/>,
		)
		const chip = screen.getByRole('link', {
			name: 'example.com/a-very-long-path/that-keeps-going, opens in a new tab',
		})
		expect(chip.textContent).toBe('example.com/a-very-long-path/t…')
		expect(chip.getAttribute('target')).toBe('_blank')
	})
})
