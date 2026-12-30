import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Actor = {
	id: string
	name: string
	type: string
	description: string | null
	isSystem: boolean
	skills?: string[]
	avatar_url?: string | null
}
type Session = {
	actorId: string
	status: string
	initiatedFromObjectId: string | null
	createdAt: string
	updatedAt: string
}

let actors: Actor[] | undefined
let sessions: Session[] | undefined
let sessionsLoading = false
// The agent's skills, as the per-agent skills read returns them.
let skills: { name: string }[] | undefined
// The second read of the list for an agent that is not on it: true while it has not answered.
let recheckPending = false

vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({ data: actors }),
	useActorRecheck: (_workspaceId: string, _agentId: string, missing: boolean) => ({
		checking: missing && recheckPending,
	}),
}))
vi.mock('@/hooks/use-objects', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/hooks/use-objects')>()),
	useObject: (id: string) => ({
		data:
			id === 'df0c0300-85dd-4656-ad6c-236f9f803649'
				? { id, title: 'Fix the login bug' }
				: undefined,
	}),
}))
vi.mock('@/hooks/use-skills', () => ({
	useSkills: () => ({ data: skills }),
}))
vi.mock('@/hooks/use-sessions', () => ({
	useWorkspaceSessions: () => ({ data: sessions, isLoading: sessionsLoading }),
}))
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
			data-linked-card={rest['data-linked-card'] as string | undefined}
		>
			{children}
		</a>
	),
}))

import { AgentReferenceCard, AgentReferenceChip } from '@/components/chat/linked-object-reference'
import { unfoldCards } from '../../unfold-cards'

const WS = 'ws-1'
const AGENT_ID = 'dc2ee1b4-5659-4038-be88-0a1b298ba373'
const ITEM_ID = 'df0c0300-85dd-4656-ad6c-236f9f803649'
const fallback = <a href="/original">the original link</a>
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString()

function agentRow(overrides: Partial<Actor> = {}): Actor {
	return {
		id: AGENT_ID,
		name: 'Developer',
		type: 'agent',
		description: 'Builds and ships the code.',
		isSystem: false,
		...overrides,
	}
}

function session(status: string, overrides: Partial<Session> = {}): Session {
	return {
		actorId: AGENT_ID,
		status,
		initiatedFromObjectId: ITEM_ID,
		createdAt: hoursAgo(3),
		updatedAt: hoursAgo(2),
		...overrides,
	}
}

beforeEach(() => {
	actors = [agentRow()]
	sessions = []
	skills = undefined
	sessionsLoading = false
	recheckPending = false
})

describe('AgentReferenceCard', () => {
	// A card starts folded; open it to test what is inside.
	const renderCard = () => {
		const view = render(<AgentReferenceCard workspaceId={WS} agentId={AGENT_ID} />)
		unfoldCards()
		return view
	}

	it('shows the initials avatar, eyebrow, Working now, name and description, and nothing else', () => {
		sessions = [session('running')]
		renderCard()
		const eyebrow = screen.getByText('Agent')
		expect(eyebrow).toHaveClass('eyebrow')
		// The agent's initials stand where the kind icon tile would.
		expect(eyebrow.previousElementSibling).toHaveTextContent('DE')
		expect(eyebrow.previousElementSibling?.className).not.toContain('bg-secondary')
		expect(screen.getByText('Working now')).toBeInTheDocument()
		expect(screen.queryByText('Idle')).not.toBeInTheDocument()
		expect(screen.getAllByText('Developer').length).toBeGreaterThan(0)
		expect(screen.getByText('Builds and ships the code.')).toBeInTheDocument()
		// No owner row: the agent is not repeated under itself.
		expect(screen.getAllByText('Developer')).toHaveLength(1)
		expect(document.querySelector('[data-linked-card]')).not.toBeNull()
	})

	it('reads Idle for an agent with no active session, and shows no last active time', () => {
		sessions = [session('completed', { createdAt: hoursAgo(5), updatedAt: hoursAgo(4) })]
		const { container } = renderCard()
		expect(screen.getByText('Idle')).toBeInTheDocument()
		expect(screen.queryByText('Working now')).not.toBeInTheDocument()
		expect(container.textContent).not.toMatch(/last active|ago/i)
	})

	it('says how many sessions wait in its queue, and nothing when none do', () => {
		sessions = [
			session('running'),
			session('queued'),
			session('pending'),
			session('starting'),
			session('completed'),
			session('queued', { actorId: 'someone-else' }),
		]
		const { unmount } = renderCard()
		expect(screen.getByText('3 waiting')).toBeInTheDocument()
		unmount()
		sessions = [session('running')]
		renderCard()
		expect(screen.queryByText(/waiting/)).not.toBeInTheDocument()
	})

	it('only counts sessions of this agent as working', () => {
		sessions = [session('running', { actorId: 'someone-else' })]
		renderCard()
		expect(screen.getByText('Idle')).toBeInTheDocument()
	})

	it('leaves the description out when there is none', () => {
		actors = [agentRow({ description: null })]
		renderCard()
		expect(screen.queryByText('Builds and ships the code.')).not.toBeInTheDocument()
		expect(screen.getByText('Idle')).toBeInTheDocument()
	})

	it('shows a retired agent with its description as written', () => {
		actors = [agentRow({ description: 'RETIRED. Replaced by the Strategist.' })]
		renderCard()
		expect(screen.getByText('RETIRED. Replaced by the Strategist.')).toBeInTheDocument()
	})

	it('does not show the skill count, even when the actor list carries skills', () => {
		actors = [agentRow({ skills: ['a', 'b', 'c'] })]
		renderCard()
		expect(screen.queryByText('Skills')).not.toBeInTheDocument()
	})

	it('shows a connected tool as an agent that is Idle, never Working', () => {
		actors = [agentRow({ name: 'GitHub', isSystem: true })]
		sessions = [session('running')]
		renderCard()
		expect(screen.getByText('Idle')).toBeInTheDocument()
		expect(screen.queryByText('Working now')).not.toBeInTheDocument()
	})

	it('names the card for assistive tech: Agent, state: name', () => {
		sessions = [session('running')]
		renderCard()
		expect(
			screen.getByRole('button', { name: 'Agent, Working now: Developer. Opens details' }),
		).toBeInTheDocument()
	})

	it('never shows instructions, tools, keys or email', () => {
		actors = [
			{
				...agentRow(),
				system_prompt: 'SECRET INSTRUCTIONS',
				tools: { mcp: 'SECRET TOOLS' },
				email: 'dev@secret.example',
			} as Actor,
		]
		const { container } = renderCard()
		for (const secret of ['SECRET INSTRUCTIONS', 'SECRET TOOLS', 'dev@secret.example']) {
			expect(container.textContent).not.toContain(secret)
		}
	})

	it('shows the skeleton while the lists load', () => {
		actors = undefined
		const { unmount } = renderCard()
		expect(document.querySelector('[aria-busy="true"]')).not.toBeNull()
		unmount()
		actors = [agentRow()]
		sessionsLoading = true
		renderCard()
		expect(document.querySelector('[aria-busy="true"]')).not.toBeNull()
	})

	it('says the agent was deleted, in the dashed look, when it is not on the list', () => {
		actors = []
		renderCard()
		const card = screen.getByText('This agent was deleted')
		expect(card).toHaveClass('italic', 'border-dashed')
	})

	it('shows the skeleton, not the deleted card, while the list is read once more', () => {
		actors = []
		recheckPending = true
		renderCard()
		expect(document.querySelector('[aria-busy="true"]')).not.toBeNull()
		expect(screen.queryByText('This agent was deleted')).not.toBeInTheDocument()
	})

	it('draws nothing for a person: the caller keeps the original link', () => {
		actors = [agentRow({ type: 'human', name: 'Magnus' })]
		const { container } = renderCard()
		expect(container).toBeEmptyDOMElement()
	})

	it('keeps last active, skills and the current task off the small card', () => {
		sessions = [session('running')]
		skills = [{ name: 'coding-discipline' }]
		const { container } = renderCard()
		expect(container.textContent).not.toMatch(/last active|skills|doing now|fix the login/i)
	})

	it('opens the fuller card in a sheet on a tap, with Open going to the agent', async () => {
		const user = userEvent.setup()
		sessions = [session('running'), session('queued')]
		skills = [{ name: 'maskin-way-of-working' }, { name: 'coding-discipline' }]
		renderCard()
		await user.click(screen.getByRole('button', { name: /^Agent, Working now: Developer/ }))
		const sheet = screen.getByRole('dialog', { name: 'Item preview' })
		expect(sheet).toHaveTextContent('Developer')
		expect(sheet).toHaveTextContent('Builds and ships the code.')
		expect(sheet).toHaveTextContent('Working now')
		expect(sheet).toHaveTextContent('1 waiting')
		expect(sheet).toHaveTextContent(/Doing now\s*Fix the login bug/)
		expect(sheet).toHaveTextContent(/Last active\s*\d+h ago/)
		// Skills read A to Z.
		expect(sheet).toHaveTextContent(/Skillscoding-discipline, maskin-way-of-working/)
		expect(screen.getByRole('link', { name: 'Open' })).toBeInTheDocument()
	})

	it('starts as one row with the name and state, and unfolds', async () => {
		const user = userEvent.setup()
		sessions = [session('running')]
		render(<AgentReferenceCard workspaceId={WS} agentId={AGENT_ID} />)
		const row = screen.getByRole('button', { name: 'Unfold card: Developer' })
		expect(row).toHaveTextContent('Working now')
		expect(screen.queryByRole('button', { name: /Opens details/ })).toBeNull()
		await user.click(row)
		expect(screen.getByRole('button', { name: /Opens details/ })).toBeInTheDocument()
	})
})

describe('AgentReferenceChip', () => {
	const renderChip = () =>
		render(<AgentReferenceChip workspaceId={WS} agentId={AGENT_ID} fallback={fallback} />)

	it('keeps the original link while the lists load', () => {
		actors = undefined
		renderChip()
		expect(screen.getByText('the original link')).toBeInTheDocument()
	})

	it('reads kind, state and name as one link, with only the icon and name on the plate', () => {
		sessions = [session('running')]
		renderChip()
		const link = screen.getByRole('link', { name: 'Agent, Working now: Developer' })
		expect(link).toHaveTextContent(/Developer$/)
		expect(link.className).toContain('bg-(--chip-plate,var(--color-muted))')
		// The initials avatar at 14 px, not the Bot icon.
		expect(link.querySelector('svg')).toBeNull()
		expect(link.querySelector('.size-3\\.5')).not.toBeNull()
		expect(screen.queryByText('the original link')).not.toBeInTheDocument()
	})

	it('reads Idle in the name for an agent that is not working', () => {
		renderChip()
		expect(screen.getByRole('link', { name: 'Agent, Idle: Developer' })).toBeInTheDocument()
	})

	it('shows the short name before a long dash', () => {
		actors = [agentRow({ name: 'Developer — builds things' })]
		renderChip()
		const link = screen.getByRole('link', { name: 'Agent, Idle: Developer — builds things' })
		expect(link).toHaveTextContent(/Developer$/)
	})

	it('says Deleted agent when the agent is not on the list', () => {
		actors = []
		renderChip()
		expect(screen.getByText('Deleted agent')).toBeInTheDocument()
	})

	it('keeps the original link, not Deleted agent, while the list is read once more', () => {
		actors = []
		recheckPending = true
		renderChip()
		expect(screen.getByText('the original link')).toBeInTheDocument()
		expect(screen.queryByText('Deleted agent')).not.toBeInTheDocument()
	})

	it('shows the name of an agent that the second read of the list found', () => {
		actors = []
		recheckPending = true
		const { rerender } = renderChip()
		expect(screen.queryByText('Deleted agent')).not.toBeInTheDocument()
		actors = [agentRow({ name: 'Brand new agent' })]
		recheckPending = false
		rerender(<AgentReferenceChip workspaceId={WS} agentId={AGENT_ID} fallback={fallback} />)
		expect(screen.getByRole('link', { name: 'Agent, Idle: Brand new agent' })).toBeInTheDocument()
		expect(screen.queryByText('Deleted agent')).not.toBeInTheDocument()
	})

	it('stays the original link for a person', () => {
		actors = [agentRow({ type: 'human', name: 'Magnus' })]
		renderChip()
		expect(screen.getByText('the original link')).toBeInTheDocument()
		expect(screen.queryByRole('link', { name: /^Agent/ })).not.toBeInTheDocument()
	})
})

describe('agent chip preview and sheet', () => {
	const realMatchMedia = window.matchMedia
	const preview = () => document.querySelector('[data-linked-preview]')
	const setCapable = (capable: boolean) => {
		window.matchMedia = ((query: string) => ({
			matches: capable,
			media: query,
			addEventListener: () => {},
			removeEventListener: () => {},
		})) as unknown as typeof window.matchMedia
	}
	afterEach(() => {
		window.matchMedia = realMatchMedia
	})

	it('opens the agent card on hover with Copy link and Open, and closes on Escape', async () => {
		setCapable(true)
		const user = userEvent.setup()
		sessions = [session('running')]
		render(<AgentReferenceChip workspaceId={WS} agentId={AGENT_ID} fallback={fallback} />)
		await user.hover(screen.getByRole('link', { name: /^Agent, Working now/ }))
		expect(preview()?.textContent).toContain('Builds and ships the code.')
		expect(preview()?.textContent).toContain('Working now')
		// The fuller card: what it is doing now and when it was last active.
		expect(preview()?.textContent).toContain('Fix the login bug')
		expect(preview()?.textContent).toMatch(/Last active/)
		expect(screen.getByRole('dialog', { name: 'Item preview' })).toBe(preview())
		expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument()
		expect(screen.getByRole('link', { name: 'Open' })).toBeInTheDocument()
		await user.keyboard('{Escape}')
		expect(preview()).toBeNull()
	})

	it('has no preview for a deleted agent', () => {
		setCapable(true)
		actors = []
		render(<AgentReferenceChip workspaceId={WS} agentId={AGENT_ID} fallback={fallback} />)
		act(() => {
			fireEvent.mouseEnter(screen.getByText('Deleted agent'))
		})
		expect(preview()).toBeNull()
	})

	it('opens the agent card in the sheet on a tap where there is no preview', async () => {
		setCapable(false)
		const user = userEvent.setup()
		render(<AgentReferenceChip workspaceId={WS} agentId={AGENT_ID} fallback={fallback} />)
		await user.click(screen.getByRole('link', { name: /^Agent, Idle/ }))
		const sheet = screen.getByRole('dialog', { name: 'Item preview' })
		expect(sheet.textContent).toContain('Builds and ships the code.')
		expect(screen.getByRole('link', { name: 'Open' })).toBeInTheDocument()
	})

	it('leaves out the rows it has nothing for', async () => {
		setCapable(false)
		const user = userEvent.setup()
		render(<AgentReferenceChip workspaceId={WS} agentId={AGENT_ID} fallback={fallback} />)
		await user.click(screen.getByRole('link', { name: /^Agent, Idle/ }))
		const text = screen.getByRole('dialog', { name: 'Item preview' }).textContent ?? ''
		expect(text).not.toMatch(/Doing now|Last active|Skills|waiting/)
	})
})
