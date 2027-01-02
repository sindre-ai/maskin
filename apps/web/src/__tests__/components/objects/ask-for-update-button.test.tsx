import {
	AskForUpdateButton,
	buildAskForUpdateText,
} from '@/components/objects/ask-for-update-button'
import type { EventResponse } from '@/lib/api'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, vi } from 'vitest'
import { buildEventResponse, buildObjectResponse } from '../../factories'
import { TestWrapper } from '../../setup'

const create = vi.fn()
const trackAskForUpdateSent = vi.fn()
let events: EventResponse[] = []

vi.mock('@/lib/api', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/api')>()),
	api: { events: { create: (...args: unknown[]) => create(...args) } },
}))
vi.mock('@/lib/analytics', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/analytics')>()),
	trackAskForUpdateSent: (...args: unknown[]) => trackAskForUpdateSent(...args),
}))
vi.mock('@/lib/auth', () => ({ getStoredActor: () => ({ id: 'me' }) }))
vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({ data: [{ id: 'agent-1', name: 'Developer', type: 'agent' }] }),
}))
vi.mock('@/hooks/use-events', () => ({ useEntityEvents: () => ({ data: events }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const DAY = 24 * 60 * 60 * 1000
const object = buildObjectResponse({ id: 'task-1', type: 'task', driver: 'agent-1' })

function mine(ageMs: number, overrides: Partial<EventResponse> = {}): EventResponse {
	return buildEventResponse({
		action: 'commented',
		actorId: 'me',
		createdAt: new Date(Date.now() - ageMs).toISOString(),
		data: { content: 'Hey Developer, earlier ask.', mentions: ['agent-1'] },
		...overrides,
	})
}

function renderButton(obj = object) {
	return render(
		<TestWrapper>
			<AskForUpdateButton object={obj} workspaceId="ws-1" stalledMs={3 * DAY} />
		</TestWrapper>,
	)
}

describe('AskForUpdateButton', () => {
	beforeEach(() => {
		events = []
		create.mockReset().mockResolvedValue({})
		trackAskForUpdateSent.mockReset()
	})

	it('writes the comment text with the driver and how long it has been quiet', () => {
		expect(buildAskForUpdateText('Developer', 3 * DAY)).toBe(
			'Hey Developer, this has been quiet for 3 days. Can you post a quick update?',
		)
	})

	it('posts one comment that mentions the driver, fires one event and shows Asked just now', async () => {
		renderButton()
		const button = screen.getByRole('button', { name: 'Ask for an update' })
		expect(button).toHaveAttribute('title', 'Posts a comment on this task that mentions the driver')
		fireEvent.click(button)
		await screen.findByText('Asked just now')
		expect(create).toHaveBeenCalledTimes(1)
		expect(create).toHaveBeenCalledWith('ws-1', {
			entity_id: 'task-1',
			content: 'Hey Developer, this has been quiet for 3 days. Can you post a quick update?',
			mentions: ['agent-1'],
		})
		expect(trackAskForUpdateSent).toHaveBeenCalledTimes(1)
		expect(trackAskForUpdateSent).toHaveBeenCalledWith({ object_type: 'task' })
		expect(screen.queryByRole('button', { name: 'Ask for an update' })).not.toBeInTheDocument()
	})

	it('shows Asked and no button when my comment mentioning the driver is under 24 hours old', () => {
		events = [mine(2 * 60 * 60 * 1000)]
		renderButton()
		expect(screen.getByText('Asked 2 h ago')).toBeInTheDocument()
		expect(screen.queryByRole('button')).not.toBeInTheDocument()
		expect(create).not.toHaveBeenCalled()
	})

	it('offers the button again after 24 hours', () => {
		events = [mine(25 * 60 * 60 * 1000)]
		renderButton()
		expect(screen.getByRole('button', { name: 'Ask for an update' })).toBeInTheDocument()
	})

	it('ignores a comment by someone else and one that does not mention the driver', () => {
		events = [
			mine(60_000, { actorId: 'other' }),
			mine(60_000, { data: { content: 'x', mentions: [] } }),
		]
		renderButton()
		expect(screen.getByRole('button', { name: 'Ask for an update' })).toBeInTheDocument()
	})

	it('shows the failure line with Try again and posts nothing else', async () => {
		create.mockRejectedValueOnce(new Error('boom'))
		renderButton()
		fireEvent.click(screen.getByRole('button', { name: 'Ask for an update' }))
		await screen.findByText("Couldn't post the comment.")
		expect(trackAskForUpdateSent).not.toHaveBeenCalled()
		fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
		await waitFor(() => expect(screen.getByText('Asked just now')).toBeInTheDocument())
		expect(create).toHaveBeenCalledTimes(2)
	})

	it('draws nothing when the object has no driver', () => {
		const { container } = renderButton(buildObjectResponse({ type: 'task', driver: null }))
		expect(container).toBeEmptyDOMElement()
	})
})
