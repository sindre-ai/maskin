import { RelatedTab } from '@/components/objects/related-tab'
import { useObjectGraph, useObjects } from '@/hooks/use-objects'
import { useCreateRelationship, useDeleteRelationship } from '@/hooks/use-relationships'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { buildObjectResponse, buildRelationshipResponse } from '../../factories'
import { createWorkspaceWrapper } from '../../setup'

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

vi.mock('@/hooks/use-objects', () => ({
	useObjectGraph: vi.fn(),
	useObjects: vi.fn(),
}))

vi.mock('@/hooks/use-actors', () => ({
	useActors: vi.fn(() => ({ data: [] })),
}))

vi.mock('@/hooks/use-relationships', () => ({
	useCreateRelationship: vi.fn(),
	useDeleteRelationship: vi.fn(),
}))

vi.mock('@/components/shared/agent-working-badge', () => ({
	AgentWorkingBadge: () => <span>working</span>,
}))

function mockGraph(
	rels: ReturnType<typeof buildRelationshipResponse>[],
	connected: ReturnType<typeof buildObjectResponse>[],
) {
	vi.mocked(useObjectGraph).mockReturnValue({
		data: { relationships: rels, connected_objects: connected, events: [] },
	} as never)
}

const mutate = vi.fn()

beforeEach(() => {
	mutate.mockReset()
	vi.mocked(useObjects).mockReturnValue({ data: [] } as never)
	vi.mocked(useCreateRelationship).mockReturnValue({ mutate } as never)
	vi.mocked(useDeleteRelationship).mockReturnValue({ mutate } as never)
})

describe('RelatedTab', () => {
	it('shows a live count in the header for existing relationships', () => {
		const owner = buildObjectResponse({ id: 'obj-1', type: 'bet' })
		const linkedA = buildObjectResponse({ id: 'obj-2', title: 'Alpha' })
		const linkedB = buildObjectResponse({ id: 'obj-3', title: 'Beta' })
		mockGraph(
			[
				buildRelationshipResponse({ id: 'r1', sourceId: 'obj-1', targetId: 'obj-2' }),
				buildRelationshipResponse({ id: 'r2', sourceId: 'obj-3', targetId: 'obj-1' }),
			],
			[linkedA, linkedB],
		)

		render(<RelatedTab object={owner} />, { wrapper: createWorkspaceWrapper() })

		expect(screen.getByText('2 linked items')).toBeInTheDocument()
		expect(screen.getByText('Alpha')).toBeInTheDocument()
		expect(screen.getByText('Beta')).toBeInTheDocument()
	})

	it('renders each row as type / name / status / when, under its edge label', () => {
		const owner = buildObjectResponse({ id: 'obj-1', type: 'bet' })
		const linked = buildObjectResponse({ id: 'obj-2', title: 'Alpha' })
		mockGraph(
			[buildRelationshipResponse({ id: 'r1', sourceId: 'obj-1', targetId: 'obj-2' })],
			[linked],
		)

		render(<RelatedTab object={owner} />, { wrapper: createWorkspaceWrapper() })

		// No column headers and no sort — the list is a reading of the graph.
		expect(screen.queryByRole('columnheader')).toBeNull()
		expect(screen.getByRole('region', { name: 'Informs' })).toBeInTheDocument()
		expect(screen.getByText('Alpha')).toBeInTheDocument()
		expect(screen.getByRole('link', { name: 'Alpha' })).toBeInTheDocument()
	})

	it('names the direction and orders the groups, hiding empty ones', () => {
		const owner = buildObjectResponse({ id: 'obj-1', type: 'bet' })
		mockGraph(
			[
				buildRelationshipResponse({
					id: 'r1',
					type: 'breaks_into',
					sourceId: 'obj-1',
					targetId: 'obj-2',
				}),
				buildRelationshipResponse({
					id: 'r2',
					type: 'blocks',
					sourceId: 'obj-3',
					targetId: 'obj-1',
				}),
			],
			[
				buildObjectResponse({ id: 'obj-2', type: 'task', title: 'Child', status: 'todo' }),
				buildObjectResponse({ id: 'obj-3', type: 'task', title: 'Blocker', status: 'in_progress' }),
			],
		)

		render(<RelatedTab object={owner} />, { wrapper: createWorkspaceWrapper() })

		const labels = screen.getAllByRole('region').map((el) => el.getAttribute('aria-label'))
		expect(labels).toEqual(['Blocked by', 'Breaks into'])
		expect(screen.queryByRole('region', { name: 'Blocks' })).toBeNull()
		expect(screen.queryByRole('button', { name: /Link an item as /i })).toBeNull()
		expect(screen.getByText('2 linked items')).toBeInTheDocument()
	})

	it('shows the progress count and folds done rows', async () => {
		const user = userEvent.setup()
		const owner = buildObjectResponse({ id: 'obj-1', type: 'bet' })
		mockGraph(
			['obj-2', 'obj-3', 'obj-4'].map((id, i) =>
				buildRelationshipResponse({
					id: `r${i}`,
					type: 'breaks_into',
					sourceId: 'obj-1',
					targetId: id,
				}),
			),
			[
				buildObjectResponse({ id: 'obj-2', type: 'task', title: 'Finished', status: 'done' }),
				buildObjectResponse({ id: 'obj-3', type: 'task', title: 'Open one', status: 'todo' }),
				buildObjectResponse({ id: 'obj-4', type: 'task', title: 'Dropped', status: 'discarded' }),
			],
		)

		render(<RelatedTab object={owner} />, { wrapper: createWorkspaceWrapper() })

		expect(screen.getByText('1 of 2 done')).toBeInTheDocument()
		expect(screen.getByRole('progressbar', { name: 'Progress' })).toHaveAttribute(
			'aria-valuenow',
			'1',
		)
		expect(screen.queryByText('Finished')).toBeNull()
		await user.click(screen.getByRole('button', { name: 'Show 1 done' }))
		expect(screen.getByText('Finished')).toBeInTheDocument()
	})

	it('shows the blocked strip for an unfinished blocker and hides it when all are finished', () => {
		const owner = buildObjectResponse({ id: 'obj-1', type: 'task' })
		const rels = [
			buildRelationshipResponse({ id: 'r1', type: 'blocks', sourceId: 'obj-2', targetId: 'obj-1' }),
		]
		mockGraph(rels, [
			buildObjectResponse({ id: 'obj-2', type: 'task', title: 'Blocker', status: 'in_progress' }),
		])
		const { unmount } = render(<RelatedTab object={owner} />, {
			wrapper: createWorkspaceWrapper(),
		})
		expect(screen.getByText('Blocked by 1')).toBeInTheDocument()
		unmount()

		mockGraph(rels, [
			buildObjectResponse({ id: 'obj-2', type: 'task', title: 'Blocker', status: 'done' }),
		])
		render(<RelatedTab object={owner} />, { wrapper: createWorkspaceWrapper() })
		expect(screen.queryByText(/^Blocked by \d/)).toBeNull()
		// The group stays in the list.
		expect(screen.getByRole('region', { name: 'Blocked by' })).toBeInTheDocument()
	})

	it('shows an item linked two ways as one row with one removable chip per link', () => {
		const owner = buildObjectResponse({ id: 'obj-1', type: 'bet' })
		mockGraph(
			[
				buildRelationshipResponse({
					id: 'r1',
					type: 'informs',
					sourceId: 'obj-2',
					targetId: 'obj-1',
				}),
				buildRelationshipResponse({
					id: 'r2',
					type: 'relates_to',
					sourceId: 'obj-1',
					targetId: 'obj-2',
				}),
			],
			[buildObjectResponse({ id: 'obj-2', type: 'insight', title: 'Evidence' })],
		)

		render(<RelatedTab object={owner} />, { wrapper: createWorkspaceWrapper() })

		expect(screen.getAllByText('Evidence')).toHaveLength(1)
		expect(screen.getByText('1 linked item')).toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Remove Relates to link to Evidence' }))
		expect(mutate).toHaveBeenCalledWith('r2')
	})

	it('has one Add control and shows the empty card when there are no links', async () => {
		const user = userEvent.setup()
		const owner = buildObjectResponse({ id: 'obj-1', type: 'bet' })
		mockGraph([], [])

		render(<RelatedTab object={owner} />, { wrapper: createWorkspaceWrapper() })

		expect(screen.getByText('No links yet')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument()
		await user.click(screen.getByRole('button', { name: 'Link an item' }))
		expect(screen.getByPlaceholderText(/Search items/i)).toBeInTheDocument()
		expect(screen.getByRole('radio', { name: 'Part of' })).toBeInTheDocument()
	})

	it("a group's plus opens the picker with that group's pill selected", async () => {
		const user = userEvent.setup()
		const owner = buildObjectResponse({ id: 'obj-1', type: 'bet' })
		mockGraph(
			[
				buildRelationshipResponse({
					id: 'r1',
					type: 'blocks',
					sourceId: 'obj-2',
					targetId: 'obj-1',
				}),
			],
			[buildObjectResponse({ id: 'obj-2', type: 'task', title: 'Blocker' })],
		)

		render(<RelatedTab object={owner} />, { wrapper: createWorkspaceWrapper() })

		await user.click(screen.getByRole('button', { name: 'Add to Blocked by' }))

		expect(screen.getByRole('radio', { name: 'Blocked by' })).toHaveAttribute(
			'aria-checked',
			'true',
		)
	})

	it('links the other way round for Part of: the picked item becomes the source', async () => {
		const user = userEvent.setup()
		const owner = buildObjectResponse({ id: 'obj-1', type: 'task' })
		const parent = buildObjectResponse({ id: 'obj-9', type: 'bet', title: 'Parent bet' })
		mockGraph([], [])
		vi.mocked(useObjects).mockReturnValue({ data: [parent] } as never)

		render(<RelatedTab object={owner} />, { wrapper: createWorkspaceWrapper() })

		await user.click(screen.getByRole('button', { name: 'Link an item' }))
		await user.click(screen.getByRole('radio', { name: 'Part of' }))
		await user.click(screen.getByRole('option', { name: /Parent bet/ }))

		expect(mutate).toHaveBeenCalledWith(
			expect.objectContaining({
				source_id: 'obj-9',
				target_id: 'obj-1',
				type: 'breaks_into',
			}),
		)
	})

	it('fires the remove mutation when the row remove button is clicked', () => {
		const owner = buildObjectResponse({ id: 'obj-1', type: 'bet' })
		const linked = buildObjectResponse({ id: 'obj-2', title: 'Alpha' })
		mockGraph(
			[buildRelationshipResponse({ id: 'r1', sourceId: 'obj-1', targetId: 'obj-2' })],
			[linked],
		)

		render(<RelatedTab object={owner} />, { wrapper: createWorkspaceWrapper() })

		fireEvent.click(screen.getByRole('button', { name: /Remove link/i }))

		expect(mutate).toHaveBeenCalledWith('r1')
	})
	// Regression: a pending or failed graph fetch yields the same empty
	// `resolved` array as a genuinely unlinked object. "No related objects yet"
	// is a claim about the user's data and must not be made over either — it
	// also shipped an "Add link" CTA for links that may already exist.
	it('shows a skeleton while the graph loads, not the empty state', () => {
		vi.mocked(useObjectGraph).mockReturnValue({
			data: undefined,
			isLoading: true,
			isError: false,
		} as never)

		const { container } = render(<RelatedTab object={buildObjectResponse({ id: 'obj-1' })} />, {
			wrapper: createWorkspaceWrapper(),
		})

		expect(screen.queryByText(/No related items yet/)).toBeNull()
		// The v2 tab has no "Related (N)" heading of its own — the count lives in
		// the segmented control above it — so the skeleton is what marks the
		// pending state here.
		expect(container.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0)
	})

	it('surfaces an error when the graph fetch fails, not the empty state', () => {
		vi.mocked(useObjectGraph).mockReturnValue({
			data: undefined,
			isLoading: false,
			isError: true,
			error: new Error('boom'),
		} as never)

		render(<RelatedTab object={buildObjectResponse({ id: 'obj-1' })} />, {
			wrapper: createWorkspaceWrapper(),
		})

		expect(screen.queryByText('No related items yet')).toBeNull()
		expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load related items")
	})
})
