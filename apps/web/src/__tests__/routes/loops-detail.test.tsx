import type { LoopSummary } from '@/lib/api'
import type { FlowPeriod } from '@/lib/flow-period'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildLoopSummary } from '../factories'

const mockNavigate = vi.fn()
// Tanstack router — the route file calls `createFileRoute` at module top; the
// mock keeps the returned options shape so the component under test can be
// pulled off `Route.component`, matching `loops-index.test.tsx`.
vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../mocks/router')
	return {
		...mockTanStackRouter(),
		// Resolves the route params into the href, so a test can read where a link goes.
		Link: ({
			children,
			to,
			params,
			...rest
		}: { children: React.ReactNode; to: string; params?: Record<string, string> }) => (
			<a
				href={Object.entries(params ?? {}).reduce((href, [k, v]) => href.replace(`$${k}`, v), to)}
				{...rest}
			>
				{children}
			</a>
		),
		useNavigate: () => mockNavigate,
		createFileRoute: () => (options: Record<string, unknown>) => ({
			...options,
			useParams: () => ({ loopId: 'loop-1' }),
			useSearch: () => mockSearch,
			useNavigate: () => mockNavigate,
		}),
	}
})

// The address search of the route: which period the page opens on.
let mockSearch: Record<string, unknown> = {}
const mockUseLoops = vi.fn()
const mockRefetchLoop = vi.fn()
const mockUseLoopActivity = vi.fn()
vi.mock('@/hooks/use-loops', () => ({
	useLoop: (id: string) => {
		const loops = mockUseLoops() as { data?: LoopSummary[]; isError?: boolean }
		return {
			data: loops.data?.find((l) => l.id === id),
			isLoading: false,
			isError: loops.isError ?? false,
			refetch: mockRefetchLoop,
		}
	},
	useLoops: () => mockUseLoops(),
	useLoopActivity: () => mockUseLoopActivity(),
	useLoopMembership: () => mockUseRelationships(),
	useLoopFileIds: () => ({ data: [] }),
	useLoopMembersAmong: () => ({ data: [] }),
	useObjectsByIds: () => ({ data: [] }),
}))

const mockUseActors = vi.fn()
vi.mock('@/hooks/use-actors', () => ({
	useActors: () => mockUseActors(),
	useActor: () => ({ data: undefined }),
}))

const mockUseInstalledLoops = vi.fn()
vi.mock('@/hooks/use-installed-loops', () => ({
	useInstalledLoops: () => mockUseInstalledLoops(),
}))
// The dialogs bring their own mutations; the page only decides when they open and what
// happens after a removal, so stand in small versions.
vi.mock('@/components/loops/fork-dialog', () => ({
	ForkDialog: ({ open }: { open: boolean }) => (open ? <div>Fork dialog open</div> : null),
}))
vi.mock('@/components/loops/uninstall-dialog', () => ({
	UninstallDialog: ({
		open,
		onRemoved,
	}: { open: boolean; onRemoved?: (keepItems: boolean) => void }) =>
		open ? (
			<div>
				<button type="button" onClick={() => onRemoved?.(false)}>
					Finish remove everything
				</button>
				<button type="button" onClick={() => onRemoved?.(true)}>
					Finish keep
				</button>
			</div>
		) : null,
}))

const mockUseTriggers = vi.fn()
vi.mock('@tanstack/react-query', async (importOriginal) => ({
	...(await importOriginal<typeof import('@tanstack/react-query')>()),
	useQueryClient: () => ({
		cancelQueries: vi.fn(),
		getQueryData: vi.fn(),
		setQueryData: vi.fn(),
	}),
}))
vi.mock('@/hooks/use-briefings', () => ({
	useLoopBriefingPages: () => [],
}))
vi.mock('@/hooks/use-notifications', () => ({
	useNotifications: () => ({ data: [] }),
}))
vi.mock('@/hooks/use-triggers', () => ({
	useTriggerSummaries: () => mockUseTriggers(),
	useCreateTrigger: () => ({ mutateAsync: vi.fn(), isPending: false }),
	useUpdateTrigger: () => ({ mutate: vi.fn(), isPending: false }),
}))

const mockUseRelationships = vi.fn()

const mockDeleteObject = vi.fn()
const mockUseObject = vi.fn()
vi.mock('@/hooks/use-objects', () => ({
	useObject: () => mockUseObject(),
	useUpdateObject: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
	useDeleteObject: () => ({ mutate: mockDeleteObject, isPending: false }),
}))

vi.mock('@/lib/workspace-context', async (importOriginal) => ({
	// Keep the real WorkspaceContext: useCanWrite reads it directly.
	...(await importOriginal<typeof import('@/lib/workspace-context')>()),
	useWorkspace: () => ({ workspaceId: 'ws-1', workspace: { settings: {} } }),
}))

const trackAskBannerDecideClicked = vi.fn()
const trackLoopViewed = vi.fn()
const trackLoopResultOpened = vi.fn()
const trackPeriodPickerChanged = vi.fn()
vi.mock('@/lib/analytics', () => ({
	trackPeriodPickerChanged: (payload: unknown) => trackPeriodPickerChanged(payload),
	trackAskBannerDecideClicked: (payload: unknown) => trackAskBannerDecideClicked(payload),
	trackLoopViewed: (payload: unknown) => trackLoopViewed(payload),
	trackLoopResultOpened: (payload: unknown) => trackLoopResultOpened(payload),
}))

// Layout + heavy child components are irrelevant to the AskBanner wiring
// assertions; stub them so the route renders without their real dependencies.
vi.mock('@/components/layout/page-header', () => ({
	// Render the actions slot so the delete-affordance tests below can query it;
	// the AskBanner tests don't assert against page-header content, so exposing
	// actions here is safe for the whole file.
	PageHeader: ({ actions }: { actions?: React.ReactNode }) => <>{actions}</>,
}))
vi.mock('@/components/loops/loop-flow', () => ({
	LoopFlow: () => null,
}))
vi.mock('@/components/loops/loop-first-run-banner', () => ({
	LoopFirstRunBanner: () => null,
}))
vi.mock('@/components/loops/loop-utterance-input', () => ({
	LoopUtteranceInput: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))
vi.mock('@/components/loops/loop-detail-tabs', () => ({
	// The real strip folds tabs under "More" by measured width, which jsdom cannot measure.
	LoopDetailTabs: ({
		tabs,
		onChange,
	}: {
		tabs: { value: string; label: string }[]
		onChange: (value: string) => void
	}) => (
		<div>
			{tabs.map((t) => (
				<button key={t.value} type="button" onClick={() => onChange(t.value)}>
					{t.label}
				</button>
			))}
		</div>
	),
}))
vi.mock('@/components/loops/loop-view-tab', () => ({
	LoopViewTab: () => null,
}))
vi.mock('@/components/loops/loop-stats', () => ({
	LoopStats: () => null,
}))
// The period picker and the error line of the real section: the route passes them the period, the change handler and the failed state.
vi.mock('@/components/loops/targets-and-owners', async () => {
	const { PeriodPicker } = await import('@/components/loops/period-picker')
	return {
		TargetsAndOwners: ({
			period,
			onPeriodChange,
			failed,
			onRetry,
		}: {
			period: FlowPeriod
			onPeriodChange: (period: FlowPeriod) => void
			failed?: boolean
			onRetry?: () => void
		}) => (
			<>
				<PeriodPicker value={period} onChange={onPeriodChange} />
				{failed && (
					<p role="alert">
						Couldn't load numbers for this period.
						<button type="button" onClick={onRetry}>
							Try again
						</button>
					</p>
				)}
			</>
		),
	}
})
vi.mock('@/components/loops/loop-proposed-edit', () => ({
	LoopProposedEdit: () => null,
	diffLoopPlans: () => [],
	readStoredPlan: () => null,
}))
vi.mock('@/components/loops/loop-pill', () => ({
	LOOP_PILL_STYLES: {
		pilot: { label: 'Pilot', text: '', dot: '' },
		supervised: { label: 'Supervised', text: '', dot: '' },
		live: { label: 'Live', text: '', dot: '' },
		archived: { label: 'Archived', text: '', dot: '' },
		paused: { label: 'Paused', text: '', dot: '' },
		draft: { label: 'Draft', text: '', dot: '' },
		waiting_on_you: { label: 'Waiting on you', text: '', dot: '' },
	},
	isLiveLoopPill: () => true,
	loopPillStyle: (pill: string) => ({ label: pill, text: '', dot: '' }),
}))
vi.mock('@/components/objects/object-detail-body', () => ({
	ObjectDetailBody: () => null,
}))
vi.mock('@/components/objects/timeline-tab', () => ({
	TimelineTab: () => null,
}))
vi.mock('@/components/shared/editable-title', () => ({
	EditableTitle: () => null,
}))

import { Route } from '@/routes/_authed/$workspaceId/loops/$loopId'

const LoopDetailRoute = (Route as unknown as { component: React.FC }).component

beforeEach(() => {
	vi.clearAllMocks()
	mockUseLoopActivity.mockReturnValue({ data: [] })
	mockUseTriggers.mockReturnValue({ data: [] })
	mockUseActors.mockReturnValue({ data: [] })
	mockUseRelationships.mockReturnValue({ data: { itemIds: [], fileIds: [] } })
	mockUseObject.mockReturnValue({ data: undefined })
	mockUseInstalledLoops.mockReturnValue({ data: undefined })
})

describe('LoopDetailRoute — AskBanner wiring', () => {
	it('uses the loop-level waitingOnViewer bit and waitingCount for the banner', () => {
		const loop = buildLoopSummary({
			id: 'loop-1',
			waitingOnViewer: true,
			waitingCount: 4,
			agentIds: ['actor-first-agent'],
			triggerIds: ['t-a'],
		})
		mockUseLoops.mockReturnValue({ data: [loop] })
		mockUseActors.mockReturnValue({
			data: [
				{
					id: 'actor-first-agent',
					name: 'First agent',
					type: 'agent',
					email: null,
					description: null,
					isSystem: false,
					agentState: 'idle',
				},
			],
		})
		render(<LoopDetailRoute />)

		expect(screen.getByRole('region', { name: /Pending ask/i })).toBeInTheDocument()
		// The copy is the loop's first agent + the SPEC's "is waiting on your input." tail (the trigger-actionPrompt
		// fallback has been dropped).
		expect(screen.getByText(/First agent asks/)).toBeInTheDocument()
		expect(screen.getByText(/is waiting on your input\./)).toBeInTheDocument()
		expect(screen.getByLabelText('4 pending')).toBeInTheDocument()
	})
})

describe('LoopDetailRoute — driver pill', () => {
	const agent = {
		id: 'actor-driver',
		name: 'Strategist',
		type: 'agent',
		email: null,
		description: null,
		isSystem: false,
		agentState: 'idle',
	}

	beforeEach(() => {
		mockUseLoops.mockReturnValue({ data: [buildLoopSummary({ id: 'loop-1' })] })
	})

	it('links an agent driver to the agent page', () => {
		mockUseActors.mockReturnValue({ data: [agent] })
		mockUseObject.mockReturnValue({ data: { id: 'loop-1', driver: 'actor-driver' } })
		render(<LoopDetailRoute />)

		const pill = screen.getByTestId('loop-driver')
		expect(pill).toHaveAttribute('href', '/ws-1/agents/actor-driver')
		expect(pill).toHaveTextContent('Strategist')
	})

	it('leaves a person driver as plain text', () => {
		mockUseActors.mockReturnValue({ data: [{ ...agent, id: 'actor-human', type: 'human' }] })
		mockUseObject.mockReturnValue({ data: { id: 'loop-1', driver: 'actor-human' } })
		render(<LoopDetailRoute />)

		expect(screen.getByTestId('loop-driver')).not.toHaveAttribute('href')
	})

	it('shows no pill without a driver', () => {
		mockUseObject.mockReturnValue({ data: { id: 'loop-1', driver: null } })
		render(<LoopDetailRoute />)

		expect(screen.queryByTestId('loop-driver')).not.toBeInTheDocument()
	})
})

describe('LoopDetailRoute — loop_viewed', () => {
	it('sends loop_viewed once with the loop id when the page opens', () => {
		mockUseLoops.mockReturnValue({ data: [buildLoopSummary({ id: 'loop-1' })] })
		const { rerender } = render(<LoopDetailRoute />)
		rerender(<LoopDetailRoute />)

		expect(trackLoopViewed).toHaveBeenCalledOnce()
		expect(trackLoopViewed).toHaveBeenCalledWith({ entity_id: 'loop-1' })
	})
})

describe('LoopDetailRoute — period picker', () => {
	const live = {
		label: 'Calls placed',
		source: 'metric:phone_sales.calls_this_week',
		actual: 7,
		target: 40,
		manual: false,
		windowed: true,
	}

	beforeEach(() => {
		mockSearch = {}
		mockUseLoops.mockReturnValue({ data: [buildLoopSummary({ id: 'loop-1', targets: [live] })] })
	})

	it('sends one event and puts the period in the address when a person picks another one', () => {
		render(<LoopDetailRoute />)
		fireEvent.click(screen.getByTestId('period-picker-trigger'))
		fireEvent.click(screen.getByRole('button', { name: /^Last week/ }))

		expect(trackPeriodPickerChanged).toHaveBeenCalledOnce()
		expect(trackPeriodPickerChanged).toHaveBeenCalledWith({
			flow_id: 'loop-1',
			period: 'last_week',
			location: 'targets',
		})
		expect(mockNavigate).toHaveBeenCalledWith(
			expect.objectContaining({ search: { period: 'last_week' } }),
		)
	})

	it('sends nothing on page load, with or without a period in the address', () => {
		render(<LoopDetailRoute />)
		cleanup()
		mockSearch = { period: 'last_week' }
		render(<LoopDetailRoute />)
		expect(screen.getByTestId('period-picker-trigger')).toHaveTextContent('Last week')
		expect(trackPeriodPickerChanged).not.toHaveBeenCalled()
	})

	it('sends nothing when the same period is picked again', () => {
		mockSearch = { period: 'last_week' }
		render(<LoopDetailRoute />)
		fireEvent.click(screen.getByTestId('period-picker-trigger'))
		fireEvent.click(screen.getByRole('button', { name: /^Last week/ }))
		expect(trackPeriodPickerChanged).not.toHaveBeenCalled()
	})
})

describe('LoopDetailRoute — a period that fails to load', () => {
	const live = {
		label: 'Calls placed',
		source: 'metric:phone_sales.calls_this_week',
		actual: 7,
		target: 40,
		manual: false,
		windowed: true,
	}

	beforeEach(() => {
		mockSearch = {}
		mockRefetchLoop.mockClear()
		mockUseLoops.mockReturnValue({ data: [buildLoopSummary({ id: 'loop-1', targets: [live] })] })
	})

	it('keeps the last good flow and the picker, and shows Try again under Targets', () => {
		const { rerender } = render(<LoopDetailRoute />)
		// The next period fails: the query has no data and an error.
		mockUseLoops.mockReturnValue({ data: undefined, isError: true })
		rerender(<LoopDetailRoute />)

		expect(screen.queryByText("Couldn't load flow")).not.toBeInTheDocument()
		expect(screen.getByTestId('period-picker-trigger')).toBeInTheDocument()
		expect(screen.getByText("Couldn't load numbers for this period.")).toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
		expect(mockRefetchLoop).toHaveBeenCalledOnce()
	})

	it('still shows the whole-page error when the first load fails', () => {
		mockUseLoops.mockReturnValue({ data: undefined, isError: true })
		render(<LoopDetailRoute />)
		expect(screen.getByText("Couldn't load flow")).toBeInTheDocument()
	})
})

describe('LoopDetailRoute — loop_result_opened', () => {
	const viewFileId = '6f1c2a52-0a53-4a43-9f4e-0d7a3a2d1b11'

	beforeEach(() => {
		mockUseLoops.mockReturnValue({ data: [buildLoopSummary({ id: 'loop-1' })] })
		mockUseObject.mockReturnValue({
			data: {
				id: 'loop-1',
				driver: null,
				metadata: { views: [{ name: 'Weekly numbers', file_id: viewFileId }] },
			},
		})
	})

	it('sends nothing while the flow opens on its overview', () => {
		render(<LoopDetailRoute />)

		expect(trackLoopResultOpened).not.toHaveBeenCalled()
	})

	it('sends one event with the flow id the first time a view is opened, not on later switches', async () => {
		const user = userEvent.setup()
		render(<LoopDetailRoute />)

		await user.click(screen.getByRole('button', { name: 'Weekly numbers' }))
		await user.click(screen.getByRole('button', { name: 'Overview' }))
		await user.click(screen.getByRole('button', { name: 'Weekly numbers' }))

		expect(trackLoopResultOpened).toHaveBeenCalledOnce()
		expect(trackLoopResultOpened).toHaveBeenCalledWith({
			entity_id: 'loop-1',
			result_kind: 'view',
		})
	})
})

describe('LoopDetailRoute — delete affordance', () => {
	beforeEach(() => {
		mockUseLoops.mockReturnValue({
			data: [buildLoopSummary({ id: 'loop-1', name: 'Deal pipeline' })],
		})
	})

	async function openMenu(user: ReturnType<typeof userEvent.setup>) {
		await user.click(screen.getByRole('button', { name: 'More' }))
	}

	it('opens an inline confirm when Delete flow is selected', async () => {
		const user = userEvent.setup()
		render(<LoopDetailRoute />)

		await openMenu(user)
		await user.click(screen.getByRole('menuitem', { name: /Delete flow/i }))

		expect(screen.getByText(/Delete this flow\?/i)).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Confirm' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
		expect(mockDeleteObject).not.toHaveBeenCalled()
	})

	it('fires useDeleteObject with the loop id and navigates back to /loops on success', async () => {
		mockDeleteObject.mockImplementation((_id: string, opts?: { onSuccess?: () => void }) =>
			opts?.onSuccess?.(),
		)
		const user = userEvent.setup()
		render(<LoopDetailRoute />)

		await openMenu(user)
		await user.click(screen.getByRole('menuitem', { name: /Delete flow/i }))
		await user.click(screen.getByRole('button', { name: 'Confirm' }))

		expect(mockDeleteObject).toHaveBeenCalledWith('loop-1', expect.any(Object))
		expect(mockNavigate).toHaveBeenCalledWith({
			to: '/$workspaceId/loops',
			params: { workspaceId: 'ws-1' },
		})
	})

	it('cancel dismisses the confirm without firing the delete', async () => {
		const user = userEvent.setup()
		render(<LoopDetailRoute />)

		await openMenu(user)
		await user.click(screen.getByRole('menuitem', { name: /Delete flow/i }))
		await user.click(screen.getByRole('button', { name: 'Cancel' }))

		expect(screen.queryByText(/Delete this flow\?/i)).not.toBeInTheDocument()
		expect(mockDeleteObject).not.toHaveBeenCalled()
		expect(mockNavigate).not.toHaveBeenCalled()
	})
})

describe('LoopDetailRoute — installed marketplace flow', () => {
	function install(overrides: Record<string, unknown> = {}) {
		return {
			id: 'inst-1',
			workspaceId: 'ws-1',
			sourceLoopId: 'src-1',
			objectId: 'loop-1',
			loopName: 'Meeting Flow',
			installedVersion: '1.0.0',
			isLocked: true,
			forkedAt: null,
			installedAt: null,
			updatedAt: null,
			availableVersion: '1.0.0',
			hasUpdate: false,
			...overrides,
		}
	}

	beforeEach(() => {
		mockUseLoops.mockReturnValue({
			data: [buildLoopSummary({ id: 'loop-1', name: 'Meeting Flow' })],
		})
	})

	it('offers nothing extra on a flow that was not installed from the marketplace', async () => {
		const user = userEvent.setup()
		mockUseInstalledLoops.mockReturnValue({
			data: { installs: [install({ objectId: 'another-flow' })] },
		})
		render(<LoopDetailRoute />)

		await user.click(screen.getByRole('button', { name: 'More' }))
		expect(screen.queryByRole('menuitem', { name: /Fork this flow/i })).not.toBeInTheDocument()
		expect(
			screen.queryByRole('menuitem', { name: /Remove from workspace/i }),
		).not.toBeInTheDocument()
		expect(screen.queryByText(/Managed ·/)).not.toBeInTheDocument()
	})

	it('shows the state line and opens the fork dialog from the menu on a managed flow', async () => {
		const user = userEvent.setup()
		mockUseInstalledLoops.mockReturnValue({ data: { installs: [install()] } })
		render(<LoopDetailRoute />)

		expect(screen.getByText(/Managed · v1\.0\.0/)).toBeInTheDocument()
		expect(screen.queryByText('Fork dialog open')).not.toBeInTheDocument()

		await user.click(screen.getByRole('button', { name: 'More' }))
		expect(screen.getByRole('menuitem', { name: /Remove from workspace/i })).toBeInTheDocument()
		await user.click(screen.getByRole('menuitem', { name: /Fork this flow/i }))

		expect(screen.getByText('Fork dialog open')).toBeInTheDocument()
	})

	it('keeps Remove but drops Fork once the flow is a fork', async () => {
		const user = userEvent.setup()
		mockUseInstalledLoops.mockReturnValue({ data: { installs: [install({ isLocked: false })] } })
		render(<LoopDetailRoute />)

		expect(screen.getByText(/Forked from v1\.0\.0/)).toBeInTheDocument()
		await user.click(screen.getByRole('button', { name: 'More' }))
		expect(screen.queryByRole('menuitem', { name: /Fork this flow/i })).not.toBeInTheDocument()
		expect(screen.getByRole('menuitem', { name: /Remove from workspace/i })).toBeInTheDocument()
	})

	it('leaves the page after Remove everything, and stays after Keep', async () => {
		const user = userEvent.setup()
		mockUseInstalledLoops.mockReturnValue({ data: { installs: [install()] } })
		render(<LoopDetailRoute />)

		await user.click(screen.getByRole('button', { name: 'More' }))
		await user.click(screen.getByRole('menuitem', { name: /Remove from workspace/i }))

		await user.click(screen.getByRole('button', { name: 'Finish keep' }))
		expect(mockNavigate).not.toHaveBeenCalled()

		await user.click(screen.getByRole('button', { name: 'Finish remove everything' }))
		expect(mockNavigate).toHaveBeenCalledWith({
			to: '/$workspaceId/loops',
			params: { workspaceId: 'ws-1' },
		})
	})
})

describe('LoopDetailRoute — Overview shows Ends when and the latest activity', () => {
	beforeEach(() => {
		mockUseObject.mockReturnValue({ data: { id: 'loop-1', metadata: {} } })
	})

	it('shows the Ends when text and the newest activity line without opening another tab', () => {
		mockUseLoops.mockReturnValue({
			data: [
				buildLoopSummary({
					id: 'loop-1',
					name: 'Deal pipeline',
					closeCondition: 'Every open deal has a next step.',
				}),
			],
		})
		mockUseLoopActivity.mockReturnValue({
			data: [
				{
					id: 2,
					workspaceId: 'ws-1',
					actorId: 'actor-1',
					action: 'session_completed',
					entityType: 'session',
					entityId: 'session-2',
					data: null,
					createdAt: '2026-12-12T10:00:00.000Z',
				},
				{
					id: 1,
					workspaceId: 'ws-1',
					actorId: 'actor-1',
					action: 'trigger_fired',
					entityType: 'trigger',
					entityId: 'trigger-1',
					data: null,
					createdAt: '2026-12-11T10:00:00.000Z',
				},
			],
		})
		render(<LoopDetailRoute />)

		expect(screen.getByText('Ends when')).toBeInTheDocument()
		expect(screen.getByText('Every open deal has a next step.')).toBeInTheDocument()
		expect(screen.getByText('Latest activity')).toBeInTheDocument()
		expect(screen.getByText('completed session')).toBeInTheDocument()
		expect(screen.queryByText('fired trigger')).not.toBeInTheDocument()
	})

	it('shows plain empty states when nothing is written and nothing has happened', () => {
		mockUseLoops.mockReturnValue({
			data: [buildLoopSummary({ id: 'loop-1', name: 'Deal pipeline', closeCondition: null })],
		})
		render(<LoopDetailRoute />)

		expect(screen.getByText('Not set yet.')).toBeInTheDocument()
		expect(screen.getByText('No activity yet.')).toBeInTheDocument()
	})

	it('says so when the activity call fails, and the Ends when text stays', () => {
		mockUseLoops.mockReturnValue({
			data: [
				buildLoopSummary({ id: 'loop-1', name: 'Deal pipeline', closeCondition: 'All done.' }),
			],
		})
		mockUseLoopActivity.mockReturnValue({ data: undefined, isError: true, refetch: vi.fn() })
		render(<LoopDetailRoute />)

		expect(screen.getByText(/Couldn't load the latest activity/)).toBeInTheDocument()
		expect(screen.getByText('All done.')).toBeInTheDocument()
	})
})

describe('LoopDetailRoute — slow or failing calls', () => {
	const refetch = vi.fn()

	beforeEach(() => {
		mockUseLoops.mockReturnValue({
			data: [buildLoopSummary({ id: 'loop-1', name: 'Deal pipeline' })],
		})
		mockUseObject.mockReturnValue({ data: { id: 'loop-1', metadata: {} } })
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it('shows nothing extra when every call answers', () => {
		render(<LoopDetailRoute />)

		expect(screen.queryByTestId('loop-block-error')).not.toBeInTheDocument()
	})

	it('shows a message with Try again for the steps when their calls fail, and the rest stays', async () => {
		const user = userEvent.setup()
		mockUseTriggers.mockReturnValue({ data: undefined, isError: true, refetch })
		render(<LoopDetailRoute />)

		// How the flow runs is on Setup, not Overview.
		await user.click(screen.getByRole('button', { name: 'Setup' }))
		expect(screen.getAllByTestId('loop-block-error')).toHaveLength(1)
		expect(screen.getByText(/Couldn't load how this flow runs/)).toBeInTheDocument()
		expect(screen.queryByText(/recent activity/)).not.toBeInTheDocument()

		await user.click(screen.getByRole('button', { name: 'Try again' }))
		expect(refetch).toHaveBeenCalledTimes(1)
	})

	it('shows a message for the activity when its call fails', async () => {
		const user = userEvent.setup()
		mockUseLoopActivity.mockReturnValue({ data: undefined, isError: true, refetch })
		render(<LoopDetailRoute />)

		await user.click(screen.getByRole('button', { name: 'Activity' }))
		expect(screen.getByText(/Couldn't load the flow's recent activity/)).toBeInTheDocument()
		expect(screen.queryByText(/Couldn't load how this flow runs/)).not.toBeInTheDocument()

		await user.click(screen.getByRole('button', { name: 'Try again' }))
		expect(refetch).toHaveBeenCalledTimes(1)
	})

	it('shows a message for the description when the loop object fails', () => {
		mockUseObject.mockReturnValue({ data: undefined, isError: true, refetch })
		render(<LoopDetailRoute />)

		expect(screen.getByText(/Couldn't load the description/)).toBeInTheDocument()
	})

	it('gives up on a call that is still waiting after 30 seconds', () => {
		vi.useFakeTimers()
		mockUseActors.mockReturnValue({ data: undefined, isLoading: true, refetch })
		render(<LoopDetailRoute />)
		act(() => {
			screen.getByRole('button', { name: 'Setup' }).click()
		})

		act(() => {
			vi.advanceTimersByTime(29_000)
		})
		expect(screen.queryByTestId('loop-block-error')).not.toBeInTheDocument()

		act(() => {
			vi.advanceTimersByTime(1_000)
		})
		expect(screen.getByText(/Couldn't load how this flow runs/)).toBeInTheDocument()
		expect(screen.getByText(/The server may be busy/)).toBeInTheDocument()
	})
})
