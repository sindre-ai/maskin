import { ComposerLinkBar, type ComposerLinkBarState } from '@/components/chat/composer-link-bar'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

const state: ComposerLinkBarState = {
	href: 'https://example.com/docs',
	anchor: { left: 40, right: 90, top: 300, bottom: 320 },
	opening: 1,
}

function setup(patch: Partial<Parameters<typeof ComposerLinkBar>[0]> = {}) {
	const props = {
		state,
		announcement: '',
		onClose: vi.fn(),
		onApply: vi.fn(),
		onRemove: vi.fn(),
		...patch,
	}
	render(
		<>
			<button type="button">box</button>
			<ComposerLinkBar {...props} />
		</>,
	)
	return props
}

afterEach(() => vi.useRealTimers())

describe('ComposerLinkBar', () => {
	it('shows the address with Open, Edit and Remove, in a group called Link', () => {
		setup()
		expect(screen.getByRole('group', { name: 'Link' })).toBeInTheDocument()
		expect(screen.getByText('https://example.com/docs')).toBeInTheDocument()
		expect(screen.getByRole('link', { name: 'Open link' })).toHaveAttribute(
			'href',
			'https://example.com/docs',
		)
		expect(screen.getByRole('link', { name: 'Open link' })).toHaveAttribute('target', '_blank')
		expect(screen.getByRole('button', { name: 'Edit link' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Remove link' })).toBeInTheDocument()
	})

	it('draws nothing when closed, but keeps the announcement for screen readers', () => {
		setup({ state: null, announcement: 'Linked to https://example.com. Press Control Z to undo.' })
		expect(screen.queryByRole('group', { name: 'Link' })).toBeNull()
		expect(screen.getByRole('status')).toHaveTextContent('Press Control Z to undo.')
	})

	it('closes after five seconds', () => {
		vi.useFakeTimers()
		const props = setup()
		act(() => vi.advanceTimersByTime(4900))
		expect(props.onClose).not.toHaveBeenCalled()
		act(() => vi.advanceTimersByTime(200))
		expect(props.onClose).toHaveBeenCalledWith(false)
	})

	it('waits while focus is inside and starts again when it leaves', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true })
		const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
		const props = setup()
		await user.tab()
		await user.tab()
		expect(screen.getByRole('link', { name: 'Open link' })).toHaveFocus()
		act(() => vi.advanceTimersByTime(8000))
		expect(props.onClose).not.toHaveBeenCalled()
		screen.getByText('box').focus()
		act(() => vi.advanceTimersByTime(5100))
		expect(props.onClose).toHaveBeenCalledWith(false)
	})

	it('closes on Escape and puts the caret back in the box', async () => {
		const props = setup()
		screen.getByRole('button', { name: 'Edit link' }).focus()
		await userEvent.keyboard('{Escape}')
		expect(props.onClose).toHaveBeenCalledWith(true)
	})

	it('removes the link', async () => {
		const props = setup()
		await userEvent.click(screen.getByRole('button', { name: 'Remove link' }))
		expect(props.onRemove).toHaveBeenCalled()
	})

	it('edits in the format bar field: filled, applied with Enter, error text for a bad address', async () => {
		const props = setup()
		await userEvent.click(screen.getByRole('button', { name: 'Edit link' }))
		const field = screen.getByLabelText('Link address')
		expect(field).toHaveValue('https://example.com/docs')
		expect(field).toHaveFocus()
		await userEvent.clear(field)
		await userEvent.type(field, 'not an address{Enter}')
		expect(screen.getByRole('alert')).toHaveTextContent('Enter a web address or an email link.')
		expect(props.onApply).not.toHaveBeenCalled()
		await userEvent.clear(field)
		await userEvent.type(field, 'example.org/new{Enter}')
		expect(props.onApply).toHaveBeenCalledWith('https://example.org/new')
	})

	it('goes back from Edit to the view with Escape, without closing', async () => {
		const props = setup()
		await userEvent.click(screen.getByRole('button', { name: 'Edit link' }))
		await userEvent.keyboard('{Escape}')
		expect(screen.getByRole('button', { name: 'Edit link' })).toBeInTheDocument()
		expect(props.onClose).not.toHaveBeenCalled()
	})
})
