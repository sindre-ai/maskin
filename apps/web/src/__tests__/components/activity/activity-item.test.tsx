import { ActivityItemView } from '@/components/activity/activity-item'
import { render, screen } from '@testing-library/react'
import { buildActorResponse, buildEventResponse } from '../../factories'

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

describe('ActivityItemView', () => {
	it('renders actor name and event description', () => {
		const actor = buildActorResponse({ name: 'Alice' })
		const event = buildEventResponse({ action: 'created', entityType: 'bet' })

		render(<ActivityItemView event={event} actor={actor} />)

		expect(screen.getByText('Alice')).toBeInTheDocument()
		expect(screen.getByText('proposed bet')).toBeInTheDocument()
	})

	it('marks an agent actor with the AI badge', () => {
		const actor = buildActorResponse({ name: 'Synthesizer', type: 'agent' })
		const event = buildEventResponse({ action: 'created', entityType: 'bet' })

		render(<ActivityItemView event={event} actor={actor} />)

		expect(screen.getByTestId('ai-badge')).toBeInTheDocument()
	})

	it('does not mark a human actor with the AI badge', () => {
		const actor = buildActorResponse({ name: 'Alice', type: 'human' })
		const event = buildEventResponse({ action: 'created', entityType: 'bet' })

		render(<ActivityItemView event={event} actor={actor} />)

		expect(screen.queryByTestId('ai-badge')).not.toBeInTheDocument()
	})

	it('shows "Unknown" when actor is undefined', () => {
		const event = buildEventResponse({ action: 'created', entityType: 'insight' })

		render(<ActivityItemView event={event} />)

		expect(screen.getByText('Unknown')).toBeInTheDocument()
	})

	it('shows entity title when present in event data', () => {
		const actor = buildActorResponse()
		const event = buildEventResponse({ data: { title: 'My Bet' } })

		render(<ActivityItemView event={event} actor={actor} />)

		expect(screen.getByText('My Bet')).toBeInTheDocument()
	})

	it('shows entity title from nested updated data', () => {
		const actor = buildActorResponse()
		const event = buildEventResponse({
			action: 'updated',
			data: { updated: { title: 'Updated Title' } },
		})

		render(<ActivityItemView event={event} actor={actor} />)

		expect(screen.getByText('Updated Title')).toBeInTheDocument()
	})

	it('shows error badge for failed events', () => {
		const actor = buildActorResponse()
		const event = buildEventResponse({ action: 'session_failed' })

		render(<ActivityItemView event={event} actor={actor} />)

		expect(screen.getByText('error')).toBeInTheDocument()
	})

	it('does not show error badge for normal events', () => {
		const actor = buildActorResponse()
		const event = buildEventResponse({ action: 'created' })

		render(<ActivityItemView event={event} actor={actor} />)

		expect(screen.queryByText('error')).not.toBeInTheDocument()
	})

	it('renders entity title as link when workspaceId is provided', () => {
		const actor = buildActorResponse()
		const event = buildEventResponse({
			entityId: 'obj-1',
			workspaceId: 'ws-1',
			data: { title: 'Clickable' },
		})

		render(<ActivityItemView event={event} actor={actor} workspaceId="ws-1" />)

		const link = screen.getByText('Clickable')
		expect(link.tagName).toBe('A')
		expect(link).toHaveClass('hover:underline')
	})

	it('applies reduced opacity for agent actors', () => {
		const agent = buildActorResponse({ type: 'agent', name: 'Bot' })
		const event = buildEventResponse()

		const { container } = render(<ActivityItemView event={event} actor={agent} />)

		expect(container.firstChild).toHaveClass('opacity-75')
	})

	it('hides entity title when contextEntityId matches event.entityId', () => {
		const actor = buildActorResponse()
		const event = buildEventResponse({
			entityId: 'obj-1',
			entityType: 'bet',
			data: { title: 'My Bet' },
		})

		render(<ActivityItemView event={event} actor={actor} contextEntityId="obj-1" />)

		expect(screen.queryByText('My Bet')).not.toBeInTheDocument()
	})

	it('uses descriptionOverride in place of the formatted description', () => {
		const actor = buildActorResponse()
		const event = buildEventResponse({ action: 'status_changed' })

		render(
			<ActivityItemView
				event={event}
				actor={actor}
				descriptionOverride="set the status to Active"
			/>,
		)

		expect(screen.getByText('set the status to Active')).toBeInTheDocument()
	})

	it('shows entity title when contextEntityId is set but does not match', () => {
		const actor = buildActorResponse()
		const event = buildEventResponse({
			entityId: 'obj-1',
			entityType: 'bet',
			data: { title: 'My Bet' },
		})

		render(<ActivityItemView event={event} actor={actor} contextEntityId="obj-other" />)

		expect(screen.getByText('My Bet')).toBeInTheDocument()
	})

	it('renders the timestamp in a fixed-width tabular-nums mono column (AC-U3)', () => {
		const actor = buildActorResponse()
		const event = buildEventResponse({ createdAt: new Date(Date.now() - 5 * 60_000).toISOString() })

		render(<ActivityItemView event={event} actor={actor} />)

		const timeEl = screen.getByText(/ago|now/) as HTMLElement
		expect(timeEl.tagName).toBe('TIME')
		expect(timeEl).toHaveClass('font-mono')
		expect(timeEl).toHaveClass('tabular-nums')
		expect(timeEl).toHaveClass('w-14')
		expect(timeEl).toHaveClass('text-right')
		expect(timeEl).toHaveClass('shrink-0')
	})
})
