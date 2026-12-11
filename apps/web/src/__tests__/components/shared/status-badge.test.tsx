import { StatusBadge } from '@/components/shared/status-badge'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

describe('StatusBadge', () => {
	it('renders status text', () => {
		render(<StatusBadge status="active" />)
		expect(screen.getByText('active')).toBeInTheDocument()
	})

	it('replaces underscores with spaces in display', () => {
		render(<StatusBadge status="in_progress" />)
		expect(screen.getByText('in progress')).toBeInTheDocument()
	})

	it('renders as button when onClick provided', () => {
		render(<StatusBadge status="active" onClick={() => {}} />)
		expect(screen.getByRole('button')).toBeInTheDocument()
	})

	it('calls onClick when clicked', async () => {
		const user = userEvent.setup()
		const onClick = vi.fn()
		render(<StatusBadge status="active" onClick={onClick} />)

		await user.click(screen.getByRole('button'))
		expect(onClick).toHaveBeenCalledOnce()
	})

	it('calls onClick on Enter key', async () => {
		const user = userEvent.setup()
		const onClick = vi.fn()
		render(<StatusBadge status="active" onClick={onClick} />)

		screen.getByRole('button').focus()
		await user.keyboard('{Enter}')
		expect(onClick).toHaveBeenCalledOnce()
	})

	it('calls onClick on Space key', async () => {
		const user = userEvent.setup()
		const onClick = vi.fn()
		render(<StatusBadge status="active" onClick={onClick} />)

		screen.getByRole('button').focus()
		await user.keyboard('{ }')
		expect(onClick).toHaveBeenCalledOnce()
	})

	it('does not render button role when no onClick', () => {
		render(<StatusBadge status="active" />)
		expect(screen.queryByRole('button')).not.toBeInTheDocument()
	})

	it('renders in_review as "in review"', () => {
		render(<StatusBadge status="in_review" />)
		expect(screen.getByText('in review')).toBeInTheDocument()
	})

	it('maps the archived status to its own token classes (warm stone, distinct from paused)', () => {
		const { container } = render(<StatusBadge status="archived" />)
		const badge = container.firstElementChild as HTMLElement
		expect(badge.className).toContain('bg-status-archived-bg')
		expect(badge.className).toContain('text-status-archived-text')
		expect(badge.className).not.toContain('paused')
	})

	describe('variant="dot-word"', () => {
		it('renders a leading dot and the status word', () => {
			render(<StatusBadge status="active" variant="dot-word" />)
			expect(screen.getByText('active')).toBeInTheDocument()
			const dot = screen.getByTestId('status-dot')
			expect(dot).toBeInTheDocument()
			expect(dot).toHaveAttribute('aria-hidden', 'true')
		})

		it('carries the status text color class so the dot picks up bg-current', () => {
			const { container } = render(<StatusBadge status="in_progress" variant="dot-word" />)
			const pill = container.querySelector('[aria-label="Status in progress"]')
			expect(pill).not.toBeNull()
			expect(pill?.className).toContain('text-status-in_progress-text')
		})

		it('replaces underscores with spaces in dot-word label', () => {
			render(<StatusBadge status="in_review" variant="dot-word" />)
			expect(screen.getByText('in review')).toBeInTheDocument()
		})

		it('is not a Badge/outline pill — no bg-status-*-bg class', () => {
			const { container } = render(<StatusBadge status="active" variant="dot-word" />)
			const pill = container.querySelector('[aria-label="Status active"]')
			expect(pill?.className).not.toMatch(/bg-status-.*-bg/)
		})
	})
})

describe('StatusBadge ring', () => {
	it('names the status for assistive tech and the hover title', () => {
		render(<StatusBadge status="in_review" variant="ring" />)
		const ring = screen.getByRole('img', { name: 'Status in review' })
		expect(ring.querySelector('title')?.textContent).toBe('In review')
	})

	it('draws a cross for cancelled work and a pause mark for blocked work', () => {
		const { container, rerender } = render(<StatusBadge status="cancelled" variant="ring" />)
		expect(container.querySelector('path[d^="M6.5 6.5"]')).not.toBeNull()
		expect(container.querySelector('circle[stroke-dasharray]')).toBeNull()
		rerender(<StatusBadge status="blocked" variant="ring" />)
		expect(container.querySelector('path[d^="M7.4"]')).not.toBeNull()
		expect(container.querySelector('svg')?.getAttribute('class')).toContain('text-warning')
	})

	it('draws a quarter ring for pilot and a half ring for supervised flows', () => {
		const { container, rerender } = render(<StatusBadge status="pilot" variant="ring" />)
		expect(container.querySelector('circle[stroke-dasharray="4.71 18.85"]')).not.toBeNull()
		rerender(<StatusBadge status="supervised" variant="ring" />)
		expect(container.querySelector('circle[stroke-dasharray="9.42 18.85"]')).not.toBeNull()
	})

	it('draws a muted ring with a short dash for archived', () => {
		const { container } = render(<StatusBadge status="archived" variant="ring" />)
		expect(screen.getByRole('img', { name: 'Status archived' })).toBeTruthy()
		expect(container.querySelector('path[d="M6.5 9h5"]')).not.toBeNull()
		expect(container.querySelector('circle[stroke-dasharray]')).toBeNull()
		expect(container.querySelector('svg')?.getAttribute('class')).toContain('text-muted-foreground')
	})

	it('keeps the dashed ring for work that has not started only', () => {
		const { container, rerender } = render(<StatusBadge status="todo" variant="ring" />)
		expect(container.querySelector('circle[stroke-dasharray="2.2 2.2"]')).not.toBeNull()
		rerender(<StatusBadge status="waiting_for_legal" variant="ring" />)
		expect(container.querySelector('circle[stroke-dasharray]')).toBeNull()
	})
})
