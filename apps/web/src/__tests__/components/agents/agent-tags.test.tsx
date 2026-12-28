import { AgentTags } from '@/components/agents/agent-tags'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorkspaceWrapper } from '../../setup'

const mutate = vi.fn()
const trackAdded = vi.fn()
const actorsMock = vi.hoisted(() => ({ data: [] as { tags?: string[] }[] }))

vi.mock('@/hooks/use-actors', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/hooks/use-actors')>()),
	useActors: () => ({ data: actorsMock.data }),
	useUpdateActor: () => ({ mutate, isPending: false }),
}))

vi.mock('@/lib/analytics', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/analytics')>()),
	trackAgentTeamTagAdded: (p: unknown) => trackAdded(p),
}))

const agent = (tags: string[] = ['Growth']) => ({ id: 'a1', name: 'Planner', tags })

function renderTags(tags?: string[], role: 'owner' | 'viewer' = 'owner') {
	return render(<AgentTags agent={agent(tags)} />, {
		wrapper: createWorkspaceWrapper({ role }),
	})
}

function addTag(value: string) {
	fireEvent.click(screen.getByRole('button', { name: /Add tag/ }))
	const input = screen.getByRole('textbox', { name: 'New tag' })
	fireEvent.change(input, { target: { value } })
	fireEvent.keyDown(input, { key: 'Enter' })
}

beforeEach(() => {
	mutate.mockReset()
	trackAdded.mockReset()
	actorsMock.data = []
})

describe('AgentTags', () => {
	it('saves the whole list when Enter adds a tag, keeping the typed case', () => {
		renderTags(['Growth'])
		addTag('Tech Team')
		expect(mutate).toHaveBeenCalledTimes(1)
		expect(mutate.mock.calls[0][0]).toEqual({ id: 'a1', data: { tags: ['Growth', 'Tech Team'] } })
		// The chip shows at once, before the server answers.
		expect(screen.getByText('Tech Team')).toBeInTheDocument()
	})

	it('says Saved, then counts the add without the tag text', async () => {
		renderTags(['Growth'])
		addTag('tech')
		const { onSuccess } = mutate.mock.calls[0][1]
		act(() => onSuccess({ tags: ['Growth', 'tech'] }))
		expect(await screen.findByText('Saved · tech added')).toBeInTheDocument()
		expect(trackAdded).toHaveBeenCalledWith({ tag_count_after: 2, source: 'agent_page' })
		expect(JSON.stringify(trackAdded.mock.calls)).not.toContain('"tech"')
	})

	it('saves a removal and says so, with no add event', async () => {
		renderTags(['Growth', 'Tech'])
		fireEvent.click(screen.getByRole('button', { name: 'Remove tag Growth' }))
		expect(mutate.mock.calls[0][0]).toEqual({ id: 'a1', data: { tags: ['Tech'] } })
		act(() => mutate.mock.calls[0][1].onSuccess({ tags: ['Tech'] }))
		expect(await screen.findByText('Saved · Growth removed')).toBeInTheDocument()
		expect(trackAdded).not.toHaveBeenCalled()
	})

	it('puts the chip back and shows an error when the save fails', async () => {
		renderTags(['Growth', 'Tech'])
		fireEvent.click(screen.getByRole('button', { name: 'Remove tag Growth' }))
		expect(screen.queryByText('Growth')).toBeNull()
		act(() => mutate.mock.calls[0][1].onError(new Error('boom')))
		await waitFor(() => expect(screen.getByText('Growth')).toBeInTheDocument())
		expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save. Try again.")
	})

	it('refuses a duplicate in any case and keeps the field open', () => {
		renderTags(['Growth'])
		addTag('growth')
		expect(mutate).not.toHaveBeenCalled()
		expect(screen.getByRole('alert')).toHaveTextContent('Already on this agent.')
		expect(screen.getByRole('textbox', { name: 'New tag' })).toBeInTheDocument()
	})

	it('refuses an eleventh tag', () => {
		renderTags(Array.from({ length: 10 }, (_, i) => `t${i}`))
		addTag('one-more')
		expect(mutate).not.toHaveBeenCalled()
		expect(screen.getByRole('alert')).toHaveTextContent('An agent can have up to 10 tags.')
	})

	it('limits a tag to 40 characters', () => {
		renderTags([])
		fireEvent.click(screen.getByRole('button', { name: /Add tag/ }))
		expect(screen.getByRole('textbox', { name: 'New tag' })).toHaveAttribute('maxlength', '40')
	})

	it('offers tags other agents carry and adds one on click', () => {
		actorsMock.data = [{ tags: ['Product'] }, { tags: ['product', 'Ops'] }]
		renderTags(['Growth'])
		fireEvent.click(screen.getByRole('button', { name: /Add tag/ }))
		const options = within(screen.getByLabelText('Existing tags'))
			.getAllByRole('button')
			.map((o) => o.textContent)
		expect(options).toEqual(['Ops', 'Product'])
		fireEvent.mouseDown(screen.getByRole('button', { name: 'Ops' }))
		expect(mutate.mock.calls[0][0].data.tags).toEqual(['Growth', 'Ops'])
	})

	it('says the first tag, A to Z, is the team', () => {
		renderTags(['Growth'])
		expect(screen.getByText(/The first tag, A to Z, is the team\./)).toBeInTheDocument()
	})

	it('shows a viewer the chips with no add or remove', () => {
		renderTags(['Growth'], 'viewer')
		expect(screen.getByText('Growth')).toBeInTheDocument()
		expect(screen.queryByRole('button')).toBeNull()
	})

	it('draws nothing for a viewer when the agent has no tags', () => {
		const { container } = renderTags([], 'viewer')
		expect(container).toBeEmptyDOMElement()
	})
})
