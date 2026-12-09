import { LoopPlanCard, defaultLoopName } from '@/components/loops/loop-plan-card'
import type { LoopPlan } from '@/lib/loop-plan'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

// The created state renders a Link to the new loop; the card is unit-tested
// without a router.
vi.mock('@tanstack/react-router', () => ({
	Link: ({ to, params, children, ...rest }: Record<string, unknown>) => {
		let href = String(to)
		if (params) {
			for (const [k, v] of Object.entries(params as Record<string, string>)) {
				href = href.replace(`$${k}`, v)
			}
		}
		return (
			<a href={href} {...(rest as Record<string, unknown>)}>
				{children as React.ReactNode}
			</a>
		)
	},
}))

const mockProviders = vi.fn()
const mockIntegrations = vi.fn()
vi.mock('@/hooks/use-integrations', () => ({
	useProviders: () => ({ data: mockProviders() }),
	useIntegrations: () => ({ data: mockIntegrations() }),
}))

const plan: LoopPlan = {
	objectTypes: [
		{
			type: 'feedback',
			name: 'Feedback',
			role: 'Submissions from customers',
			live: 'new type · 4 states',
			stateChain: ['new', 'triage', 'approved', 'published'],
			isNew: true,
		},
	],
	triggers: [
		{
			kindLabel: 'EVENT',
			whenClause: 'when a new feedback is added',
			targetAgent: 'Feedback agent',
			thenWrites: [{ act: 'state_change', type: 'feedback', state: 'triage' }, { act: 'notify' }],
			isNew: true,
			whenChip: { type: 'feedback', state: 'triage' },
		},
	],
	agents: [{ avatar: 'FB', name: 'Feedback agent', role: 'triages feedback', count: 1 }],
	stopForOperator: 'before it proceeds',
}

function baseProps(overrides: Partial<Parameters<typeof LoopPlanCard>[0]> = {}) {
	return {
		plan,
		onCreate: vi.fn(),
		onStartOver: vi.fn(),
		workspaceId: 'ws-1',
		...overrides,
	}
}

beforeEach(() => {
	mockProviders.mockReturnValue([])
	mockIntegrations.mockReturnValue([])
})

describe('defaultLoopName', () => {
	it('derives the default loop name from the first object type', () => {
		expect(defaultLoopName(plan)).toBe('Feedback flow')
	})
})

describe('LoopPlanCard', () => {
	it('reads the plan back under four plain section titles', () => {
		render(<LoopPlanCard {...baseProps()} />)

		expect(screen.getByText('Proposed flow')).toBeInTheDocument()
		expect(screen.getByText('Not created yet')).toBeInTheDocument()
		expect(screen.getByRole('heading', { level: 3, name: 'Feedback flow' })).toBeInTheDocument()
		for (const title of [
			'What starts it',
			'Who does the work',
			'When it stops for you',
			'This adds a new type of item',
		]) {
			expect(screen.getByRole('heading', { level: 4, name: title })).toBeInTheDocument()
		}
		expect(screen.getByText(/^When a new feedback is added\./)).toBeInTheDocument()
		expect(screen.getByText('Feedback agent')).toBeInTheDocument()
		expect(screen.getByText('Before it proceeds.')).toBeInTheDocument()
	})

	it('shows no system words or code names', () => {
		const { container } = render(<LoopPlanCard {...baseProps()} />)
		const text = container.textContent ?? ''
		for (const word of [
			'ITEM TYPE',
			'TRIGGER',
			'AGENT',
			'EVENT',
			'NEW TYPE',
			'JUST ADDED',
			'WHEN',
			'THEN',
			'state_change',
			'state change',
		]) {
			expect(text).not.toContain(word)
		}
		// Section titles are plain sentence case, not the all-caps eyebrow style.
		expect(container.querySelector('.eyebrow')).toBeNull()
	})

	it("says what the agent does in the user's words", () => {
		render(<LoopPlanCard {...baseProps()} />)
		expect(
			screen.getByText('Triages feedback, then moves Feedback to Triage and tells you. 1 step.'),
		).toBeInTheDocument()
	})

	it('says the flow does not stop for you when the plan has no stop point', () => {
		render(<LoopPlanCard {...baseProps({ plan: { ...plan, stopForOperator: null } })} />)
		expect(screen.getByText('It does not stop for you. It runs on its own.')).toBeInTheDocument()
		expect(
			screen.getByText('Want to decide something first? Try “Ask me before it publishes”.'),
		).toBeInTheDocument()
		expect(screen.queryByText('Before it proceeds.')).not.toBeInTheDocument()
	})

	it('names the new item type with its number of states', () => {
		render(<LoopPlanCard {...baseProps()} />)
		expect(
			screen.getByText(
				/Feedback does not exist in your workspace yet\. Creating this flow adds it, with 4 states\./,
			),
		).toBeInTheDocument()
		expect(screen.getByText('new')).toBeInTheDocument()
	})

	it('hides the new item type section when no type is new', () => {
		render(
			<LoopPlanCard
				{...baseProps({
					plan: { ...plan, objectTypes: [{ ...plan.objectTypes[0], isNew: false }] },
				})}
			/>,
		)
		expect(screen.queryByText('This adds a new type of item')).not.toBeInTheDocument()
	})

	it('pulses nothing on a finished plan', () => {
		const { container } = render(<LoopPlanCard {...baseProps()} />)
		expect(container.querySelector('[class*="animate-pulse"]')).toBeNull()
	})

	it('does not fire create on render (nothing is created until Create is pressed)', () => {
		const onCreate = vi.fn()
		render(<LoopPlanCard {...baseProps({ onCreate })} />)
		expect(onCreate).not.toHaveBeenCalled()
	})

	it('offers no builder path — the footer is Start over + Create flow only', () => {
		render(<LoopPlanCard {...baseProps()} />)
		expect(screen.queryByRole('button', { name: /adjust/i })).not.toBeInTheDocument()
		expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
		expect(screen.getByRole('button', { name: /^start over$/i })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: /create flow/i })).toBeInTheDocument()
	})

	it('calls onCreate when Create flow is pressed', async () => {
		const user = userEvent.setup()
		const onCreate = vi.fn()
		render(<LoopPlanCard {...baseProps({ onCreate })} />)

		await user.click(screen.getByRole('button', { name: /create flow/i }))
		expect(onCreate).toHaveBeenCalled()
	})

	it('calls onStartOver to clear to a fresh draft', async () => {
		const user = userEvent.setup()
		const onStartOver = vi.fn()
		render(<LoopPlanCard {...baseProps({ onStartOver })} />)

		await user.click(screen.getByRole('button', { name: /^start over$/i }))
		expect(onStartOver).toHaveBeenCalled()
	})

	it('reads the footer summary off the plan rather than fixed copy', () => {
		render(<LoopPlanCard {...baseProps()} />)
		expect(
			screen.getByText(
				'1 new item type, 1 step, 1 agent. Nothing is created until you press Create flow.',
			),
		).toBeInTheDocument()
	})

	it('keeps Create flow reachable below md as a bar fixed to the bottom', () => {
		render(<LoopPlanCard {...baseProps()} />)
		const bar = screen
			.getByRole('button', { name: /create flow/i })
			.closest('div[class*="max-md:fixed"]')
		expect(bar).not.toBeNull()
		expect(bar?.className).toContain('max-md:bottom-0')
		expect(bar?.className).toContain('env(safe-area-inset-bottom)')
		expect(screen.getByRole('button', { name: /create flow/i }).className).toContain(
			'max-md:min-h-11',
		)
		expect(screen.getByText('Nothing is created until you press Create flow.')).toBeInTheDocument()
	})
})

describe('LoopPlanCard — created state', () => {
	function createdProps() {
		return baseProps({ created: true, createdId: 'loop-1' })
	}

	it('does not claim the loop is running', () => {
		// Creating writes the loop object and its plan snapshot only — no triggers
		// are provisioned, so a "running" claim would be false and the operator
		// would wait for a cycle that can never start.
		render(<LoopPlanCard {...createdProps()} />)
		expect(screen.queryByText(/is running/i)).not.toBeInTheDocument()
		expect(screen.queryByText(/watch it move/i)).not.toBeInTheDocument()
	})

	it('says the item type, steps and agent are still a preview', () => {
		render(<LoopPlanCard {...createdProps()} />)
		expect(screen.getByText(/nothing runs yet/i)).toBeInTheDocument()
		expect(screen.getByText(/are a preview until they are attached/i)).toBeInTheDocument()
	})

	it('links to the created loop', () => {
		render(<LoopPlanCard {...createdProps()} />)
		expect(screen.getByRole('link', { name: /open flow/i })).toHaveAttribute(
			'href',
			'/ws-1/loops/loop-1',
		)
	})
})

// D9 — Needs connecting first section.
describe('LoopPlanCard — Needs connecting first', () => {
	beforeEach(() => {
		mockProviders.mockReturnValue([
			{ name: 'slack', displayName: 'Slack', authType: 'oauth2', events: [] },
			{ name: 'github', displayName: 'GitHub', authType: 'oauth2', events: [] },
		])
		mockIntegrations.mockReturnValue([])
	})

	function slackPlan(): LoopPlan {
		return {
			...plan,
			triggers: [
				{
					...plan.triggers[0],
					whenClause: 'when a slack message arrives in the #ops channel',
				},
			],
		}
	}

	it('renders the section when the plan has a trigger', () => {
		render(<LoopPlanCard {...baseProps({ plan: slackPlan() })} />, { wrapper: TestWrapper })
		expect(screen.getByText('Needs connecting first')).toBeInTheDocument()
	})

	it('marks a required provider as needs connecting when no integration is active', () => {
		render(<LoopPlanCard {...baseProps({ plan: slackPlan() })} />, { wrapper: TestWrapper })
		expect(screen.getByLabelText(/slack not connected/i)).toBeInTheDocument()
		expect(screen.getByRole('link', { name: /^connect$/i })).toHaveAttribute(
			'href',
			'/ws-1/settings/integrations',
		)
	})

	it('opens the Connect link in a new tab so /loops/new stays mounted', () => {
		render(<LoopPlanCard {...baseProps({ plan: slackPlan() })} />, { wrapper: TestWrapper })
		expect(screen.getByRole('link', { name: /^connect$/i })).toHaveAttribute('target', '_blank')
	})

	it('marks a required provider as connected when the workspace has an active integration', () => {
		mockIntegrations.mockReturnValue([
			{ id: 'int-1', provider: 'slack', status: 'active', config: {} },
		])
		render(<LoopPlanCard {...baseProps({ plan: slackPlan() })} />, { wrapper: TestWrapper })
		expect(screen.getByLabelText(/slack connected/i)).toBeInTheDocument()
		expect(screen.queryByRole('link', { name: /^connect$/i })).not.toBeInTheDocument()
	})

	it('appends the Connect X sentence to the footer only when something is missing', () => {
		const { rerender } = render(<LoopPlanCard {...baseProps({ plan: slackPlan() })} />, {
			wrapper: TestWrapper,
		})
		expect(screen.getByText(/connect slack to enable this flow/i)).toBeInTheDocument()
		expect(screen.getByText(/connect slack or skip it first/i)).toBeInTheDocument()

		mockIntegrations.mockReturnValue([
			{ id: 'int-1', provider: 'slack', status: 'active', config: {} },
		])
		rerender(<LoopPlanCard {...baseProps({ plan: slackPlan() })} />)
		expect(screen.queryByText(/connect slack to enable/i)).not.toBeInTheDocument()
	})

	it('blocks Create while a required provider is not connected', () => {
		render(<LoopPlanCard {...baseProps({ plan: slackPlan() })} />, { wrapper: TestWrapper })
		expect(screen.getByRole('button', { name: /create flow/i })).toBeDisabled()
	})

	it('unblocks Create once the operator skips the missing connection', async () => {
		const user = userEvent.setup()
		render(<LoopPlanCard {...baseProps({ plan: slackPlan() })} />, { wrapper: TestWrapper })
		await user.click(screen.getByRole('button', { name: /skip for now/i }))
		expect(screen.getByRole('button', { name: /create flow/i })).toBeEnabled()
	})

	it('says what runs next once the flow is created', () => {
		render(<LoopPlanCard {...baseProps({ plan: slackPlan(), created: true, createdId: 'l1' })} />, {
			wrapper: TestWrapper,
		})
		expect(screen.getByText(/next: connect slack so the triggers can fire/i)).toBeInTheDocument()
	})

	it('enables Create when every required provider is connected', () => {
		mockIntegrations.mockReturnValue([
			{ id: 'int-1', provider: 'slack', status: 'active', config: {} },
		])
		render(<LoopPlanCard {...baseProps({ plan: slackPlan() })} />, { wrapper: TestWrapper })
		expect(screen.getByRole('button', { name: /create flow/i })).toBeEnabled()
	})

	it('renders a "no integrations required" note when the plan needs nothing', () => {
		render(<LoopPlanCard {...baseProps()} />, { wrapper: TestWrapper })
		expect(screen.getByText('Needs connecting first')).toBeInTheDocument()
		expect(
			screen.getByText('Nothing to connect. This flow runs on Maskin alone.'),
		).toBeInTheDocument()
	})

	it('does not render the section when there is no trigger', () => {
		render(<LoopPlanCard {...baseProps({ plan: { ...plan, triggers: [] } })} />, {
			wrapper: TestWrapper,
		})
		expect(screen.queryByText('Needs connecting first')).not.toBeInTheDocument()
	})
})
