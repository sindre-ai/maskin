import { MessageToolbar } from '@/components/chat/message-toolbar'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

afterEach(cleanup)

function toolbar(overrides: Partial<React.ComponentProps<typeof MessageToolbar>> = {}) {
	const props: React.ComponentProps<typeof MessageToolbar> = {
		reactions: [],
		onToggleReaction: vi.fn(),
		canReact: true,
		canWrite: true,
		onReply: vi.fn(),
		onCopy: vi.fn(),
		onRetry: vi.fn(),
		retryLabel: 'Ask again',
		pickerOpen: false,
		onPickerOpenChange: vi.fn(),
		menuOpen: false,
		onMenuOpenChange: vi.fn(),
		...overrides,
	}
	render(<MessageToolbar {...props} />, { wrapper: TestWrapper })
	return props
}

describe('MessageToolbar', () => {
	it('is one toolbar with reactions, reply, copy and More', () => {
		toolbar()
		expect(screen.getAllByRole('toolbar')).toHaveLength(1)
		expect(screen.getByRole('button', { name: 'React with 👍' })).toBeTruthy()
		expect(screen.getByRole('button', { name: 'React with ✅' })).toBeTruthy()
		expect(screen.getByRole('button', { name: 'React with 👀' })).toBeTruthy()
		expect(screen.getByRole('button', { name: 'Add reaction' })).toBeTruthy()
		expect(screen.getByRole('button', { name: 'Reply in thread' })).toBeTruthy()
		expect(screen.getByRole('button', { name: 'Copy text' })).toBeTruthy()
		expect(screen.getByRole('button', { name: 'More' })).toBeTruthy()
	})

	it('shows Edit only when the message is yours', () => {
		toolbar()
		expect(screen.queryByRole('button', { name: 'Edit message' })).toBeNull()
		cleanup()
		toolbar({ onEdit: vi.fn() })
		expect(screen.getByRole('button', { name: 'Edit message' })).toBeTruthy()
	})

	it('runs the quick reaction, reply and copy actions', () => {
		const props = toolbar()
		fireEvent.click(screen.getByRole('button', { name: 'React with ✅' }))
		expect(props.onToggleReaction).toHaveBeenCalledWith('✅')
		fireEvent.click(screen.getByRole('button', { name: 'Reply in thread' }))
		expect(props.onReply).toHaveBeenCalled()
		fireEvent.click(screen.getByRole('button', { name: 'Copy text' }))
		expect(props.onCopy).toHaveBeenCalled()
	})

	it('marks a reaction you already gave as pressed', () => {
		toolbar({
			reactions: [{ emoji: '👍', count: 1, reactedByMe: true, actors: [] }],
		})
		const mine = screen.getByRole('button', { name: 'Take back 👍' })
		expect(mine.getAttribute('aria-pressed')).toBe('true')
	})

	it("keeps Ask again in More, with today's retry", () => {
		const props = toolbar({ menuOpen: true })
		fireEvent.click(screen.getByRole('menuitem', { name: /Ask again/ }))
		expect(props.onRetry).toHaveBeenCalled()
	})

	it('switches the write actions off for a viewer', () => {
		toolbar({ canWrite: false, onEdit: vi.fn() })
		expect(
			(screen.getByRole('button', { name: 'Edit message' }) as HTMLButtonElement).disabled,
		).toBe(true)
		expect((screen.getByRole('button', { name: 'More' }) as HTMLButtonElement).disabled).toBe(true)
	})

	// A display none toolbar cannot take focus, so a keyboard user could never open it. The idle
	// toolbar is hidden with opacity and pointer-events instead, and opens on focus-within.
	it('keeps the idle toolbar reachable by Tab', () => {
		toolbar({ onEdit: vi.fn() })
		const bar = screen.getByRole('toolbar')
		const classes = bar.className.split(/\s+/)
		expect(classes).not.toContain('hidden')
		expect(classes).toContain('flex')
		expect(classes).toContain('opacity-0')
		expect(classes).toContain('pointer-events-none')
		expect(classes).toContain('group-focus-within:opacity-100')
		expect(classes).toContain('group-focus-within:pointer-events-auto')
		for (const name of ['React with 👍', 'Reply in thread', 'Copy text', 'Edit message', 'More']) {
			const button = screen.getByRole('button', { name })
			expect(button.tabIndex).not.toBe(-1)
			button.focus()
			expect(document.activeElement).toBe(button)
		}
	})

	it('stays visible while the picker or More menu is open', () => {
		toolbar({ menuOpen: true })
		const classes = screen.getByRole('toolbar').className.split(/\s+/)
		expect(classes).toContain('opacity-100')
		expect(classes).toContain('pointer-events-auto')
	})
})
