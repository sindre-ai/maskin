import { PageSearchInput } from '@/components/shared/page-search-input'
import type { ListSection } from '@/lib/list-search'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'

// A page whose filter state is one status, as the Agents list has it.
function Harness() {
	const [status, setStatus] = useState<string | undefined>(undefined)
	const [text, setText] = useState('')
	const sections: ListSection[] = [
		{
			id: 'status',
			heading: 'Status',
			options: [
				{ id: 'working', label: 'Working' },
				{ id: 'idle', label: 'Idle' },
			],
			selected: status ? [status] : [],
			onSelect: setStatus,
			onRemove: () => setStatus(undefined),
		},
	]
	return (
		<>
			<PageSearchInput value={text} onChange={setText} label="Search agents" sections={sections} />
			<output data-testid="state">{`${status ?? 'none'}|${text}`}</output>
		</>
	)
}

describe('PageSearchInput with filters', () => {
	it('opens the @ menu, picks an option as a pill and leaves the typed words alone', async () => {
		const user = userEvent.setup()
		render(<Harness />)
		const box = screen.getByRole('searchbox', { name: 'Search agents' })
		await user.type(box, 'ada @wor')
		expect(screen.getByRole('option', { name: 'Working' })).toBeInTheDocument()
		await user.keyboard('{Enter}')
		expect(screen.getByTestId('state')).toHaveTextContent('working|ada ')
		expect(
			screen.getByRole('button', { name: 'Remove filter: Status: Working' }),
		).toBeInTheDocument()
	})

	it('says so when nothing in a section starts with the letters', async () => {
		const user = userEvent.setup()
		render(<Harness />)
		await user.type(screen.getByRole('searchbox', { name: 'Search agents' }), '@zz')
		expect(screen.getByText('Nothing in status starts with “@zz”.')).toBeInTheDocument()
	})

	it('removes the last pill with Backspace in an empty field, and Esc closes the menu first', async () => {
		const user = userEvent.setup()
		render(<Harness />)
		const box = screen.getByRole('searchbox', { name: 'Search agents' })
		await user.type(box, '@idle{Enter}')
		expect(screen.getByTestId('state')).toHaveTextContent('idle|')
		await user.type(box, '@')
		await user.keyboard('{Escape}')
		expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
		expect(box).toHaveValue('@')
		await user.clear(box)
		await user.keyboard('{Backspace}')
		expect(screen.getByTestId('state')).toHaveTextContent('none|')
	})
})
