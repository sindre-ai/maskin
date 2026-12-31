import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const useLoop = vi.fn()
const useTrigger = vi.fn()
let actors: Array<{ id: string; name: string; type: string }> | undefined

vi.mock('@/hooks/use-loops', () => ({
	useLoop: (id: string, ws: string) => useLoop(id, ws),
}))
vi.mock('@/hooks/use-triggers', () => ({
	useTrigger: (id: string, ws: string) => useTrigger(id, ws),
}))
vi.mock('@/hooks/use-actors', () => ({ useActors: () => ({ data: actors }) }))
vi.mock('@tanstack/react-router', () => ({
	Link: ({
		children,
		className,
		...rest
	}: { children: React.ReactNode; className?: string } & Record<string, unknown>) => (
		<a
			href="/x"
			className={className}
			aria-label={rest['aria-label'] as string | undefined}
			tabIndex={rest.tabIndex as number | undefined}
			data-linked-card={rest['data-linked-card'] as string | undefined}
		>
			{children}
		</a>
	),
}))

import {
	LoopReferenceCard,
	LoopReferenceChip,
	TriggerReferenceCard,
	TriggerReferenceChip,
} from '@/components/chat/linked-object-reference'
import { unfoldCards } from '../../unfold-cards'

const WS = 'ws-1'
const LOOP_ID = 'c9389ff0-5ba6-4eae-a49c-4d4c4e84e6c0'
const TRIGGER_ID = 'd0490aa1-6cb7-4faf-b5ad-5e5d5f95f7d1'
const fallback = <a href="/original">the original link</a>

function loopRow(overrides: Record<string, unknown> = {}) {
	return {
		id: LOOP_ID,
		workspaceId: WS,
		name: 'Nightly triage',
		content: 'Sorts new insights into bets.',
		pill: 'supervised',
		agentIds: ['a-1', 'a-2'],
		inProgressCount: 3,
		closedCount: 7,
		updatedAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
		...overrides,
	}
}

function triggerRow(overrides: Record<string, unknown> = {}) {
	return {
		id: TRIGGER_ID,
		workspaceId: WS,
		name: 'Morning sweep',
		type: 'cron',
		config: { expression: '0 9 * * 1-5' },
		actionPrompt: 'SECRET INSTRUCTION TEXT',
		targetActorId: 'a-1',
		enabled: true,
		...overrides,
	}
}

const found = (data: unknown) => ({ data, isLoading: false })

beforeEach(() => {
	useLoop.mockReset()
	useTrigger.mockReset()
	actors = [
		{ id: 'a-1', name: 'Developer', type: 'agent' },
		{ id: 'a-2', name: 'Strategist', type: 'agent' },
	]
})

describe('LoopReferenceCard', () => {
	// A card starts folded; open it to test what is inside.
	const renderCard = (preview = false) => {
		const view = render(<LoopReferenceCard workspaceId={WS} loopId={LOOP_ID} preview={preview} />)
		unfoldCards()
		return view
	}

	it('shows tile, eyebrow, state, name, description, activity and the owner row', () => {
		useLoop.mockReturnValue(found(loopRow()))
		renderCard()
		const eyebrow = screen.getByText('Flow')
		expect(eyebrow).toHaveClass('eyebrow')
		expect(eyebrow.previousElementSibling?.className).toContain('bg-secondary')
		expect(screen.getByText('Supervised')).toBeInTheDocument()
		expect(screen.getByText('Nightly triage')).toBeInTheDocument()
		expect(screen.getByText('Sorts new insights into bets.')).toBeInTheDocument()
		// The agents are the owner row, not a fact.
		expect(screen.queryByText('Agents')).not.toBeInTheDocument()
		expect(screen.queryByText('Developer, Strategist')).not.toBeInTheDocument()
		expect(screen.getByText('Activity')).toBeInTheDocument()
		expect(screen.getByText('3 items open')).toBeInTheDocument()
		expect(screen.queryByText(/Updated/)).not.toBeInTheDocument()
		expect(document.querySelector('[data-linked-card]')).not.toBeNull()
	})

	it('puts the first agent, not all of them, in the footer', () => {
		useLoop.mockReturnValue(found(loopRow()))
		renderCard()
		expect(screen.getByText('Developer')).toBeInTheDocument()
		expect(screen.queryByText('Strategist')).not.toBeInTheDocument()
	})

	it('falls back to completed items, and says nothing for a live loop without items', () => {
		useLoop.mockReturnValue(found(loopRow({ inProgressCount: 0 })))
		const { unmount } = renderCard()
		expect(screen.getByText('7 items completed')).toBeInTheDocument()
		unmount()
		useLoop.mockReturnValue(found(loopRow({ inProgressCount: 0, closedCount: 0 })))
		renderCard()
		expect(screen.queryByText(/items/)).not.toBeInTheDocument()
		expect(screen.queryByText('Activity')).not.toBeInTheDocument()
	})

	it('uses the Loops page line for paused, draft and waiting loops', () => {
		const lines: Record<string, string> = {
			paused: 'Paused — not running',
			draft: 'Draft — not live yet',
			waiting_on_you: 'Waiting on you',
		}
		for (const [pill, line] of Object.entries(lines)) {
			useLoop.mockReturnValue(found(loopRow({ pill })))
			const { unmount } = renderCard()
			expect(screen.getAllByText(line).length).toBeGreaterThan(0)
			unmount()
		}
	})

	it('leaves the description out when there is none, and the agents when there are none', () => {
		useLoop.mockReturnValue(found(loopRow({ content: null, agentIds: [] })))
		renderCard()
		expect(screen.queryByText('Sorts new insights into bets.')).not.toBeInTheDocument()
		expect(screen.queryByText('Developer')).not.toBeInTheDocument()
		expect(screen.queryByText('Agents')).not.toBeInTheDocument()
	})

	it('shows the skeleton while loops load', () => {
		useLoop.mockReturnValue({ data: undefined, isLoading: true })
		renderCard()
		expect(document.querySelector('[aria-busy="true"]')).not.toBeNull()
	})

	it('says the loop was deleted, in the dashed look', () => {
		useLoop.mockReturnValue(found(undefined))
		renderCard()
		const card = screen.getByText('This flow was deleted')
		expect(card).toHaveClass('italic', 'border-dashed')
		expect(card.querySelector('svg')?.getAttribute('class')).toContain('lucide-trash')
	})

	it('is a preview that is a plain box and not counted as a card', () => {
		useLoop.mockReturnValue(found(loopRow()))
		renderCard(true)
		expect(document.querySelector('[data-linked-card]')).toBeNull()
		expect(screen.queryByRole('link')).toBeNull()
	})
})

describe('TriggerReferenceCard', () => {
	// A card starts folded; open it to test what is inside.
	const renderCard = () => {
		const view = render(<TriggerReferenceCard workspaceId={WS} triggerId={TRIGGER_ID} />)
		unfoldCards()
		return view
	}

	it('shows tile, eyebrow, state, name, when it fires and the agent it wakes once', () => {
		useTrigger.mockReturnValue(found(triggerRow()))
		renderCard()
		const eyebrow = screen.getByText('Trigger')
		expect(eyebrow).toHaveClass('eyebrow')
		expect(eyebrow.previousElementSibling?.className).toContain('bg-secondary')
		expect(screen.getByText('On')).toHaveClass('text-success')
		expect(screen.getByText('Morning sweep')).toBeInTheDocument()
		expect(screen.getByText(/^Runs /)).toBeInTheDocument()
		expect(screen.queryByText('Wakes')).not.toBeInTheDocument()
		// The agent is named once, in the owner row.
		expect(screen.getAllByText('Developer')).toHaveLength(1)
		expect(screen.queryByText(/Updated/)).not.toBeInTheDocument()
	})

	it('never shows the instruction text or the raw schedule', () => {
		// A step inside a weekday window is a schedule the app cannot put into words.
		useTrigger.mockReturnValue(found(triggerRow({ config: { expression: '*/15 9-17 * * 1-5' } })))
		const { container } = renderCard()
		expect(container.textContent).not.toContain('SECRET INSTRUCTION TEXT')
		expect(container.textContent).not.toContain('*/15 9-17 * * 1-5')
		expect(screen.getByText('Runs on a schedule')).toBeInTheDocument()
	})

	it('describes a schedule the app can put into words', () => {
		useTrigger.mockReturnValue(found(triggerRow({ config: { expression: '0 9 * * *' } })))
		renderCard()
		// 09:00 UTC is 10:00 or 11:00 in Copenhagen, depending on the season.
		expect(screen.getByText(/^Runs every day at 1[01]:00$/)).toBeInTheDocument()
	})

	it('reads Off muted for a trigger that is off', () => {
		useTrigger.mockReturnValue(found(triggerRow({ enabled: false })))
		renderCard()
		expect(screen.getByText('Off')).toHaveClass('text-muted-foreground')
	})

	it('says Unknown when the agent is no longer in the actor list', () => {
		useTrigger.mockReturnValue(found(triggerRow({ targetActorId: 'gone' })))
		renderCard()
		expect(screen.getAllByText('Unknown')).toHaveLength(1)
	})

	it('shows the skeleton while triggers load, and Deleted trigger when it is missing', () => {
		useTrigger.mockReturnValue({ data: undefined, isLoading: true })
		const { unmount } = renderCard()
		expect(document.querySelector('[aria-busy="true"]')).not.toBeNull()
		unmount()
		useTrigger.mockReturnValue(found(undefined))
		renderCard()
		expect(screen.getByText('This trigger was deleted')).toBeInTheDocument()
	})
})

describe('LoopReferenceChip', () => {
	const renderChip = () =>
		render(<LoopReferenceChip workspaceId={WS} loopId={LOOP_ID} fallback={fallback} />)

	it('keeps the original link while loops load', () => {
		useLoop.mockReturnValue({ data: undefined, isLoading: true })
		renderChip()
		expect(screen.getByText('the original link')).toBeInTheDocument()
	})

	it('reads kind, state and name as one link, with only the icon and name on the plate', () => {
		useLoop.mockReturnValue(found(loopRow({ pill: 'live' })))
		renderChip()
		const link = screen.getByRole('link', { name: 'Flow, live: Nightly triage' })
		expect(link).toHaveTextContent(/^\u2060?Nightly triage$/)
		expect(link.className).toContain('bg-(--chip-plate,var(--color-muted))')
		expect(link.querySelector('svg')).not.toBeNull()
		expect(screen.queryByText('live')).not.toBeInTheDocument()
		expect(screen.queryByText('the original link')).not.toBeInTheDocument()
	})

	it('says Deleted flow when the loop is not in the list', () => {
		useLoop.mockReturnValue(found(undefined))
		renderChip()
		expect(screen.getByText('Deleted flow')).toBeInTheDocument()
	})
})

describe('TriggerReferenceChip', () => {
	const renderChip = () =>
		render(<TriggerReferenceChip workspaceId={WS} triggerId={TRIGGER_ID} fallback={fallback} />)

	it('reads kind, state and name as one link', () => {
		useTrigger.mockReturnValue(found(triggerRow()))
		renderChip()
		expect(screen.getByRole('link', { name: 'Trigger, on: Morning sweep' })).toBeInTheDocument()
	})

	it('shows only the icon and name on the plate, no state word and no agent', () => {
		useTrigger.mockReturnValue(found(triggerRow()))
		renderChip()
		const link = screen.getByRole('link', { name: 'Trigger, on: Morning sweep' })
		expect(link).toHaveTextContent(/^\u2060?Morning sweep$/)
		expect(link.querySelector('svg')).not.toBeNull()
	})

	it('reads off for a trigger that is off', () => {
		useTrigger.mockReturnValue(found(triggerRow({ enabled: false })))
		renderChip()
		expect(screen.getByRole('link', { name: 'Trigger, off: Morning sweep' })).toBeInTheDocument()
	})

	it('keeps the original link while triggers load, and says Deleted trigger when gone', () => {
		useTrigger.mockReturnValue({ data: undefined, isLoading: true })
		const { unmount } = renderChip()
		expect(screen.getByText('the original link')).toBeInTheDocument()
		unmount()
		useTrigger.mockReturnValue(found(undefined))
		renderChip()
		expect(screen.getByText('Deleted trigger')).toBeInTheDocument()
	})
})

describe('loop and trigger chip preview', () => {
	const realMatchMedia = window.matchMedia
	beforeEach(() => {
		window.matchMedia = ((query: string) => ({
			matches: true,
			media: query,
			addEventListener: () => {},
			removeEventListener: () => {},
		})) as unknown as typeof window.matchMedia
		useLoop.mockReturnValue(found(loopRow()))
		useTrigger.mockReturnValue(found(triggerRow()))
	})
	afterEach(() => {
		window.matchMedia = realMatchMedia
	})
	const preview = () => document.querySelector('[data-linked-preview]')

	it('opens the loop card on hover and closes it on Escape', async () => {
		const user = userEvent.setup()
		render(<LoopReferenceChip workspaceId={WS} loopId={LOOP_ID} fallback={fallback} />)
		await user.hover(screen.getByRole('link', { name: /^Flow, supervised/ }))
		expect(preview()?.textContent).toContain('Sorts new insights into bets.')
		expect(screen.getByRole('dialog', { name: 'Item preview' })).toBe(preview())
		expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument()
		expect(screen.getByRole('link', { name: 'Open' })).toBeInTheDocument()
		await user.keyboard('{Escape}')
		expect(preview()).toBeNull()
	})

	it('opens the trigger card on focus', async () => {
		const user = userEvent.setup()
		render(<TriggerReferenceChip workspaceId={WS} triggerId={TRIGGER_ID} fallback={fallback} />)
		await user.tab()
		expect(preview()?.textContent).toContain('Morning sweep')
		expect(preview()?.textContent).not.toContain('SECRET INSTRUCTION TEXT')
		await user.tab()
		expect(screen.getByRole('button', { name: 'Copy link' })).toHaveFocus()
		await user.tab()
		expect(screen.getByRole('link', { name: 'Open' })).toHaveFocus()
	})

	it('has no preview for a deleted loop', () => {
		useLoop.mockReturnValue(found(undefined))
		render(<LoopReferenceChip workspaceId={WS} loopId={LOOP_ID} fallback={fallback} />)
		act(() => {
			fireEvent.mouseEnter(screen.getByText('Deleted flow'))
		})
		expect(preview()).toBeNull()
	})
})

describe('loop and trigger chip sheet', () => {
	beforeEach(() => {
		useLoop.mockReturnValue(found(loopRow()))
		useTrigger.mockReturnValue(found(triggerRow()))
	})
	const sheet = () => screen.queryByRole('dialog', { name: 'Item preview' })

	it('opens the loop card in the sheet on a tap, as plain content', async () => {
		const user = userEvent.setup()
		render(<LoopReferenceChip workspaceId={WS} loopId={LOOP_ID} fallback={fallback} />)
		await user.click(screen.getByRole('link', { name: /^Flow, supervised/ }))
		expect(sheet()?.textContent).toContain('Sorts new insights into bets.')
		expect(sheet()?.querySelectorAll('a')).toHaveLength(1)
		expect(screen.getByRole('link', { name: 'Open' })).toBeInTheDocument()
	})

	it('opens the trigger card in the sheet on a tap, without the instruction text', async () => {
		const user = userEvent.setup()
		render(<TriggerReferenceChip workspaceId={WS} triggerId={TRIGGER_ID} fallback={fallback} />)
		await user.click(screen.getByRole('link', { name: /^Trigger, on/ }))
		expect(sheet()?.textContent).toContain('Morning sweep')
		expect(sheet()?.textContent).not.toContain('SECRET INSTRUCTION TEXT')
	})

	it('opens no sheet for a deleted loop', async () => {
		const user = userEvent.setup()
		useLoop.mockReturnValue(found(undefined))
		render(<LoopReferenceChip workspaceId={WS} loopId={LOOP_ID} fallback={fallback} />)
		await user.click(screen.getByText('Deleted flow'))
		expect(sheet()).toBeNull()
	})
})

describe('loop and trigger card fold', () => {
	it('starts a loop card as one row and unfolds it, then folds it again', async () => {
		const user = userEvent.setup()
		useLoop.mockReturnValue(found(loopRow()))
		render(<LoopReferenceCard workspaceId={WS} loopId={LOOP_ID} />)
		const row = screen.getByRole('button', { name: 'Unfold card: Nightly triage' })
		expect(row).toHaveAttribute('aria-expanded', 'false')
		expect(row).toHaveTextContent('Supervised')
		expect(screen.queryByRole('link')).toBeNull()
		await user.click(row)
		expect(screen.getByRole('button', { name: 'Fold card' })).toHaveAttribute(
			'aria-expanded',
			'true',
		)
		expect(screen.getByRole('button', { name: 'Fold card' }).closest('a')).toBeNull()
		expect(screen.getByRole('link')).toBeInTheDocument()
		await user.click(screen.getByRole('button', { name: 'Fold card' }))
		expect(screen.queryByRole('link')).toBeNull()
	})

	it('starts a trigger card as one row and unfolds it', async () => {
		const user = userEvent.setup()
		useTrigger.mockReturnValue(found(triggerRow()))
		render(<TriggerReferenceCard workspaceId={WS} triggerId={TRIGGER_ID} />)
		const row = screen.getByRole('button', { name: 'Unfold card: Morning sweep' })
		expect(row).toHaveTextContent('On')
		await user.click(row)
		expect(screen.getByRole('link')).toBeInTheDocument()
	})

	it('has no fold button on the hover preview', () => {
		useLoop.mockReturnValue(found(loopRow()))
		render(<LoopReferenceCard workspaceId={WS} loopId={LOOP_ID} preview />)
		expect(screen.queryByRole('button', { hidden: true })).toBeNull()
	})
})
