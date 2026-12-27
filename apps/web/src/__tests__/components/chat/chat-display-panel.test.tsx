import { ChatDisplayPanel } from '@/components/chat/chat-display-panel'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

function renderPanel(overrides: Partial<React.ComponentProps<typeof ChatDisplayPanel>> = {}) {
	const props = {
		show: 'all' as const,
		onShowChange: vi.fn(),
		groupBy: 'date' as const,
		onGroupByChange: vi.fn(),
		types: [],
		onTypesChange: vi.fn(),
		teams: [],
		onTeamsChange: vi.fn(),
		teamOptions: ['growth', 'tech'],
		onResetFilters: vi.fn(),
		onResetAll: vi.fn(),
		...overrides,
	}
	return { ...render(<ChatDisplayPanel {...props} />), props }
}

async function open() {
	const user = userEvent.setup()
	await user.click(screen.getByRole('button', { name: 'Display' }))
	return user
}

describe('ChatDisplayPanel', () => {
	it('has Grouping and Filters but no Ordering or Properties', async () => {
		renderPanel()
		await open()
		expect(screen.getByText('Grouping')).toBeInTheDocument()
		expect(screen.getByText('Filters')).toBeInTheDocument()
		expect(screen.queryByText('Ordering')).not.toBeInTheDocument()
		expect(screen.queryByText('Properties')).not.toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Reset all' })).toBeInTheDocument()
		expect(screen.queryByText('auto-saves')).not.toBeInTheDocument()
	})

	it('shows no count with nothing set and one per Show, Type and Team', () => {
		const { unmount } = renderPanel()
		expect(screen.getByRole('button', { name: 'Display' }).textContent).toBe('')
		unmount()
		renderPanel({ show: 'archived', types: ['direct', 'topic'], teams: ['growth'] })
		expect(screen.getByRole('button', { name: 'Display' }).textContent).toBe('3')
	})

	it('reads the chosen types collapsed and picks a type with a check and no count', async () => {
		const { props } = renderPanel({ types: ['direct'] })
		const user = await open()
		const row = screen.getByRole('button', { name: 'Type filter, Direct' })
		await user.click(row)
		const topic = screen.getByRole('button', { name: 'Topic' })
		expect(topic.textContent).toBe('Topic')
		await user.click(topic)
		expect(props.onTypesChange).toHaveBeenCalledWith(['direct', 'topic'])
		expect(screen.queryByRole('button', { name: /^Pin / })).not.toBeInTheDocument()
	})

	it('offers the workspace teams and picks more than one', async () => {
		const { props } = renderPanel({ teams: ['growth'] })
		const user = await open()
		await user.click(screen.getByRole('button', { name: 'Team filter, growth' }))
		await user.click(screen.getByRole('button', { name: 'tech' }))
		expect(props.onTeamsChange).toHaveBeenCalledWith(['growth', 'tech'])
	})

	it('shows the hint when no agent is on a team', async () => {
		renderPanel({ teamOptions: [] })
		const user = await open()
		await user.click(screen.getByRole('button', { name: 'Team filter, All' }))
		expect(
			screen.getByText('No teams yet. Open an agent and add a tag to group agents into teams.'),
		).toBeInTheDocument()
	})

	it('offers Show as one choice of five', async () => {
		const { props } = renderPanel()
		const user = await open()
		await user.click(screen.getByRole('button', { name: 'Show filter, All' }))
		for (const label of ['Unread', 'Pinned', 'Archived', 'Threads']) {
			expect(screen.getByRole('button', { name: label })).toBeInTheDocument()
		}
		await user.click(screen.getByRole('button', { name: 'Threads' }))
		expect(props.onShowChange).toHaveBeenCalledWith('threads')
	})

	it('disables Group by, Type and Team under Threads, each with a note', async () => {
		renderPanel({ show: 'threads' })
		await open()
		expect(screen.getAllByText('Not for threads')).toHaveLength(2)
		expect(screen.getAllByText('Not available for threads')).toHaveLength(1)
		expect(screen.getByRole('button', { name: 'Type filter, Not for threads' })).toBeDisabled()
		expect(screen.getByRole('button', { name: 'Team filter, Not for threads' })).toBeDisabled()
	})

	it('offers Select chats only when the list can select', async () => {
		const onSelectChats = vi.fn()
		const { unmount } = renderPanel()
		await open()
		expect(screen.queryByRole('button', { name: 'Select chats' })).not.toBeInTheDocument()
		unmount()
		renderPanel({ onSelectChats })
		const user = await open()
		await user.click(screen.getByRole('button', { name: 'Select chats' }))
		expect(onSelectChats).toHaveBeenCalledTimes(1)
	})

	describe('on a phone', () => {
		const original = window.innerWidth
		afterEach(() => {
			window.innerWidth = original
		})

		it('keeps its title row and one close button above the scroll area', async () => {
			window.innerWidth = 375
			renderPanel()
			await open()
			const close = screen.getByRole('button', { name: 'Close' })
			const scroller = screen.getByText('Grouping').closest('.overflow-y-auto')
			expect(scroller).not.toBeNull()
			// The close button is not inside the scrolling list, so rows cannot slide under it.
			expect(scroller?.contains(close)).toBe(false)
			expect(screen.getAllByRole('button', { name: 'Close' })).toHaveLength(1)
		})

		it('draws no close row on a wide screen', async () => {
			window.innerWidth = 1280
			renderPanel()
			await open()
			expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument()
		})
	})
})
