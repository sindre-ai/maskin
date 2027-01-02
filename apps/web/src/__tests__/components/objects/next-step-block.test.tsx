import {
	NextStepBlock,
	continuationLine,
	isNextStepOverdue,
} from '@/components/objects/next-step-block'
import type { NextStep } from '@/lib/api'
import type { NextStepContinuation } from '@maskin/shared'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({
		data: [
			{ id: 'agent-1', name: 'Strategist', type: 'agent' },
			{ id: 'human-1', name: 'Sebastian', type: 'human' },
		],
	}),
}))
vi.mock('@/hooks/use-objects', () => ({
	useObject: () => ({ data: { title: 'Fix the sign-up form' } }),
}))
vi.mock('@tanstack/react-router', () => ({
	Link: ({ children, className }: { children: React.ReactNode; className?: string }) => (
		<a href="/x" className={className}>
			{children}
		</a>
	),
}))

const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString()

const step = (over: Partial<NextStep> = {}): NextStep => ({
	id: 's1',
	object_id: 'o1',
	action: 'Read the sign-up numbers',
	owner_id: 'agent-1',
	due_at: hours(3),
	status: 'open',
	blocked_on_object_id: null,
	blocked_on_actor_id: null,
	blocked_on_decision_comment_id: null,
	blocked_reason: null,
	created_at: hours(-1),
	updated_at: hours(-1),
	...over,
})

const continuation = (over: Partial<NextStepContinuation> = {}): NextStepContinuation => ({
	sessions_today: 3,
	cost_today_usd: 1.2,
	last_stop_reason: 'blocked_on_person',
	last_stop_detail: 'Sebastian',
	last_decision_at: hours(-1),
	...over,
})

describe('continuationLine', () => {
	it('says how often it ran and who it waits on', () => {
		expect(continuationLine(continuation())).toBe(
			'Ran 3 times today. Last stopped: waiting on Sebastian.',
		)
	})

	it('says the stated reason of a wait', () => {
		expect(
			continuationLine(
				continuation({
					sessions_today: 1,
					last_stop_reason: 'waiting_with_reason',
					last_stop_detail: 'Dinero feed updates after 31 Dec',
				}),
			),
		).toBe('Ran 1 time today. Last stopped: waiting for Dinero feed updates after 31 Dec.')
	})

	it('names the limit when a cap stopped it', () => {
		expect(continuationLine(continuation({ last_stop_reason: 'cap_cost' }))).toBe(
			'Ran 3 times today. Last stopped: reached the daily cost limit.',
		)
	})

	it('has no line when nothing ran and the stop does not apply', () => {
		expect(continuationLine(null)).toBeNull()
		expect(
			continuationLine(continuation({ sessions_today: 0, last_stop_reason: 'not_applicable' })),
		).toBeNull()
	})

	it('leaves out the stop when the last decision was a start', () => {
		expect(continuationLine(continuation({ last_stop_reason: null }))).toBe('Ran 3 times today.')
	})
})

describe('continuationLine beside a step', () => {
	it.each([
		'done',
		'blocked_on_person',
		'blocked_on_object',
		'waiting_with_reason',
		'nothing_changed',
	] as const)('hides the stop part for %s', (reason) => {
		expect(
			continuationLine(continuation({ last_stop_reason: reason, last_stop_detail: 'x' }), {
				hasStep: true,
			}),
		).toBe('Ran 3 times today.')
	})

	it.each([
		['cap_in_a_row', 'reached the limit of runs in a row'],
		['cap_per_day', 'reached the daily run limit'],
		['cap_cost', 'reached the daily cost limit'],
		['paused', 'the agent is paused'],
	] as const)('keeps the stop part for %s', (reason, phrase) => {
		expect(continuationLine(continuation({ last_stop_reason: reason }), { hasStep: true })).toBe(
			`Ran 3 times today. Last stopped: ${phrase}.`,
		)
	})

	it('still shows every stop reason when there is no step', () => {
		expect(continuationLine(continuation({ last_stop_reason: 'done' }), { hasStep: false })).toBe(
			'Ran 3 times today. Last stopped: nothing left to do.',
		)
	})
})

describe('isNextStepOverdue', () => {
	it('is true only for an open step past its due time', () => {
		expect(isNextStepOverdue(step({ due_at: hours(-1) }))).toBe(true)
		expect(isNextStepOverdue(step({ due_at: hours(1) }))).toBe(false)
		expect(
			isNextStepOverdue(step({ status: 'blocked', due_at: hours(-1), blocked_on_object_id: 'o2' })),
		).toBe(false)
	})
})

describe('NextStepBlock', () => {
	it('renders nothing when there is no step', () => {
		const { container } = render(<NextStepBlock step={null} workspaceId="w1" />)
		expect(container).toBeEmptyDOMElement()
	})

	it('shows the action, the owner and the due date', () => {
		render(<NextStepBlock step={step()} workspaceId="w1" />)
		expect(screen.getByText('Read the sign-up numbers')).toBeInTheDocument()
		expect(screen.getByText('Strategist')).toBeInTheDocument()
		expect(screen.getByText(/Due/)).toBeInTheDocument()
		expect(document.querySelector('[data-next-step]')).not.toHaveAttribute('data-overdue')
	})

	it('marks an overdue step', () => {
		render(<NextStepBlock step={step({ due_at: hours(-2) })} workspaceId="w1" />)
		expect(screen.getByText(/Overdue/)).toHaveClass('text-warning')
		expect(document.querySelector('[data-next-step]')).toHaveAttribute('data-overdue', 'true')
	})

	it('shows a Blocked marker on the owner and due line', () => {
		render(
			<NextStepBlock
				step={step({ status: 'blocked', blocked_on_actor_id: 'human-1' })}
				workspaceId="w1"
			/>,
		)
		expect(screen.getByText('Blocked')).toBeInTheDocument()
		expect(screen.getByText(/Due/)).toBeInTheDocument()
	})

	it('hides the waiting line when the action already names who it waits on', () => {
		render(
			<NextStepBlock
				step={step({
					action: 'Waiting for Sebastian to approve the price',
					status: 'blocked',
					blocked_on_actor_id: 'human-1',
				})}
				workspaceId="w1"
			/>,
		)
		expect(screen.queryByText(/Waiting on/)).toBeNull()
		expect(screen.getByText('Blocked')).toBeInTheDocument()
	})

	it('hides the waiting line for a decision the action already mentions', () => {
		render(
			<NextStepBlock
				step={step({
					action: 'Waiting for the decision on pricing',
					status: 'blocked',
					blocked_on_decision_comment_id: 12,
				})}
				workspaceId="w1"
			/>,
		)
		expect(screen.queryByText(/Waiting on/)).toBeNull()
		expect(screen.getByText('Blocked')).toBeInTheDocument()
	})

	it('names what it waits on when the action does not', () => {
		render(
			<NextStepBlock
				step={step({ status: 'blocked', blocked_on_actor_id: 'human-1' })}
				workspaceId="w1"
			/>,
		)
		expect(screen.getByText(/Waiting on/)).toHaveTextContent('Waiting on Sebastian')
	})

	it('keeps the reason and drops the repeated name', () => {
		render(
			<NextStepBlock
				step={step({
					action: 'Waiting for Sebastian to approve the price',
					status: 'blocked',
					blocked_on_actor_id: 'human-1',
					blocked_reason: 'Which price do we show?',
				})}
				workspaceId="w1"
			/>,
		)
		expect(screen.getByText('Which price do we show?')).toBeInTheDocument()
		expect(screen.queryByText(/Waiting on/)).toBeNull()
		expect(screen.getByText('Blocked')).toBeInTheDocument()
	})

	it('shows name and reason together when the action does not name the blocker', () => {
		render(
			<NextStepBlock
				step={step({
					status: 'blocked',
					blocked_on_actor_id: 'human-1',
					blocked_reason: 'Which price do we show?',
				})}
				workspaceId="w1"
			/>,
		)
		expect(screen.getByText(/Waiting on/)).toHaveTextContent(
			'Waiting on Sebastian: Which price do we show?',
		)
	})

	it('links a step blocked on another item by its title', () => {
		render(
			<NextStepBlock
				step={step({ status: 'blocked', blocked_on_object_id: 'o2' })}
				workspaceId="w1"
			/>,
		)
		expect(screen.getByRole('link', { name: 'Fix the sign-up form' })).toBeInTheDocument()
	})

	it('keeps the link on the Blocked marker when the action already names the item', () => {
		render(
			<NextStepBlock
				step={step({
					action: 'Wait for Fix the sign-up form to land',
					status: 'blocked',
					blocked_on_object_id: 'o2',
				})}
				workspaceId="w1"
			/>,
		)
		expect(screen.queryByText(/Waiting on/)).toBeNull()
		expect(screen.getByRole('link', { name: 'Blocked' })).toBeInTheDocument()
	})

	it('shows no Blocked marker on an open step', () => {
		render(<NextStepBlock step={step()} workspaceId="w1" />)
		expect(screen.queryByText('Blocked')).toBeNull()
	})

	it('hides Last stopped under a blocked step', () => {
		render(
			<NextStepBlock
				step={step({ status: 'blocked', blocked_on_decision_comment_id: 7 })}
				continuation={continuation({ last_stop_reason: 'done', last_stop_detail: null })}
				workspaceId="w1"
			/>,
		)
		expect(screen.getByText(/Waiting on/)).toBeInTheDocument()
		expect(document.querySelector('[data-continuation]')).toHaveTextContent(/^Ran 3 times today\.$/)
		expect(screen.queryByText(/Last stopped/)).toBeNull()
	})

	it('keeps Last stopped under a step when a limit stopped the agent', () => {
		render(
			<NextStepBlock
				step={step()}
				continuation={continuation({ last_stop_reason: 'cap_per_day' })}
				workspaceId="w1"
			/>,
		)
		expect(document.querySelector('[data-continuation]')).toHaveTextContent(
			'Ran 3 times today. Last stopped: reached the daily run limit.',
		)
	})

	it('shows no line under a step when nothing ran and the stop is hidden', () => {
		render(
			<NextStepBlock
				step={step()}
				continuation={continuation({ sessions_today: 0, last_stop_reason: 'done' })}
				workspaceId="w1"
			/>,
		)
		expect(document.querySelector('[data-continuation]')).toBeNull()
	})

	it('shows the line alone when the task has no step left', () => {
		render(<NextStepBlock step={null} continuation={continuation()} workspaceId="w1" />)
		expect(document.querySelector('[data-continuation]')).toHaveTextContent(
			'Ran 3 times today. Last stopped: waiting on Sebastian.',
		)
		expect(document.querySelector('[data-next-step]')).toBeNull()
	})
})
