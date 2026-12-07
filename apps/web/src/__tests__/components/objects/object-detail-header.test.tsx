import { PlanPercentProvider } from '@/components/billing/plan-percent-context'
import {
	ObjectDetailBarActions,
	ObjectDetailIdentity,
} from '@/components/objects/object-detail-header'
import type { MemberResponse } from '@/lib/api'
import { WorkspaceContext, type WorkspaceContextValue } from '@/lib/workspace-context'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent, { PointerEventsCheckLevel } from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { buildObjectResponse, buildWorkspaceWithRole } from '../../factories'

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

const useSessionMock = vi.fn()
vi.mock('@/hooks/use-sessions', async () => {
	const actual =
		await vi.importActual<typeof import('@/hooks/use-sessions')>('@/hooks/use-sessions')
	return { ...actual, useSession: (...args: unknown[]) => useSessionMock(...args) }
})

const subscribeMock = vi.fn()
const unsubscribeMock = vi.fn()

vi.mock('@/hooks/use-subscriptions', () => ({
	useSubscribe: () => ({ mutate: subscribeMock, isPending: false }),
	useUnsubscribe: () => ({ mutate: unsubscribeMock, isPending: false }),
	useSubscribers: () => ({ data: { actors: [] } }),
}))

vi.mock('@/lib/auth', async () => {
	const actual = await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth')
	return {
		...actual,
		getStoredActor: vi.fn(() => ({ id: 'a1', name: 'Alice', type: 'human', email: null })),
	}
})

vi.mock('@/hooks/use-mobile', () => ({
	useIsMobile: () => false,
	useIsTouchViewport: () => false,
}))

const members: MemberResponse[] = [
	{ actorId: 'a-1', role: 'owner', joinedAt: null, name: 'Alice', type: 'human' },
	{ actorId: 'a-2', role: 'member', joinedAt: null, name: 'Bob', type: 'agent' },
]

function makeWrapper() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	})
	// D5 client migration: the meta row's star button uses `useStar`, which
	// reads the current workspace id via context. Wrap so ObjectDetailIdentity
	// renders under both a QueryClient and a WorkspaceContext.
	const workspace = buildWorkspaceWithRole({ id: 'ws-1' })
	const ctx: WorkspaceContextValue = {
		workspace,
		workspaceId: workspace.id,
		sseStatus: 'connected',
	}
	return ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>
			<WorkspaceContext.Provider value={ctx}>{children}</WorkspaceContext.Provider>
		</QueryClientProvider>
	)
}

const baseProps = {
	workspaceId: 'ws-1',
	statuses: ['proposed', 'active', 'done'],
	members,
	onStatusChange: vi.fn(),
	onDriverChange: vi.fn(),
	onDeleteRequest: vi.fn(),
}

describe('ObjectDetailBarActions', () => {
	// The crumb is published to the shared nav's detail bar, which renders it
	// alongside this cluster — the cluster itself carries actions only.
	it('renders no breadcrumb of its own', () => {
		const object = buildObjectResponse({ title: 'My Bet' })
		render(<ObjectDetailBarActions {...baseProps} object={object} />, { wrapper: makeWrapper() })
		expect(screen.queryByRole('link', { name: 'Items' })).toBeNull()
		expect(screen.queryByText('My Bet')).toBeNull()
	})

	it('renders the properties toggle when the host wires it', async () => {
		const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never })
		const object = buildObjectResponse({ title: 'My Bet' })
		const onTogglePropertiesRequest = vi.fn()
		render(
			<ObjectDetailBarActions
				{...baseProps}
				object={object}
				onTogglePropertiesRequest={onTogglePropertiesRequest}
				propertiesOpen={false}
			/>,
			{ wrapper: makeWrapper() },
		)
		const toggle = screen.getByRole('button', { name: 'Properties' })
		expect(toggle).toHaveAttribute('aria-expanded', 'false')
		await user.click(toggle)
		expect(onTogglePropertiesRequest).toHaveBeenCalledOnce()
	})

	it('omits the properties toggle when no handler is wired', () => {
		const object = buildObjectResponse({ title: 'My Bet' })
		render(<ObjectDetailBarActions {...baseProps} object={object} />, { wrapper: makeWrapper() })
		expect(screen.queryByRole('button', { name: 'Properties' })).toBeNull()
	})

	// Subscription is no longer a header affordance: the v2 detail bar carries
	// only the drawer toggle and the ⋯ menu, and Subscribers moved into the
	// properties drawer (object-properties-sidebar).
})

describe('ObjectDetailIdentity', () => {
	const identityProps = {
		statuses: baseProps.statuses,
		members,
		workspaceId: 'ws-1',
		onStatusChange: vi.fn(),
		onDriverChange: vi.fn(),
	}

	it('renders type badge, status chip, and driver chip above the title', () => {
		const object = buildObjectResponse({ type: 'bet', status: 'active' })
		render(<ObjectDetailIdentity {...identityProps} object={object} />, { wrapper: makeWrapper() })

		expect(screen.getByText('Bet')).toBeInTheDocument()
		expect(screen.getByText('active')).toBeInTheDocument()
		expect(screen.getByText('Driver')).toBeInTheDocument()
		expect(screen.getByText('Unassigned')).toBeInTheDocument()
	})

	it('renders a static h1 for read-only hosts that pass no onTitleChange', () => {
		const object = buildObjectResponse({ title: 'Static Title' })
		render(<ObjectDetailIdentity {...identityProps} object={object} />, { wrapper: makeWrapper() })
		expect(screen.getByRole('heading', { level: 1, name: 'Static Title' })).toBeInTheDocument()
		expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
	})

	it('renders an editable title and commits a rename on blur', async () => {
		const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never })
		const onTitleChange = vi.fn()
		const object = buildObjectResponse({ title: 'Old Title' })
		render(
			<ObjectDetailIdentity {...identityProps} object={object} onTitleChange={onTitleChange} />,
			{ wrapper: makeWrapper() },
		)

		// Click-to-edit: the heading is a real <h1> until you ask to rename.
		await user.click(screen.getByRole('heading', { level: 1, name: 'Old Title' }))
		const input = screen.getByRole('textbox', { name: 'Item title' })
		await user.clear(input)
		await user.type(input, 'New Title')
		await user.tab()

		expect(onTitleChange).toHaveBeenCalledWith('New Title')
	})

	it('does not commit when the title is blurred unchanged', async () => {
		const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never })
		const onTitleChange = vi.fn()
		const object = buildObjectResponse({ title: 'Unchanged' })
		render(
			<ObjectDetailIdentity {...identityProps} object={object} onTitleChange={onTitleChange} />,
			{ wrapper: makeWrapper() },
		)

		await user.click(screen.getByRole('heading', { level: 1, name: 'Unchanged' }))
		await user.click(screen.getByRole('textbox', { name: 'Item title' }))
		await user.tab()

		expect(onTitleChange).not.toHaveBeenCalled()
	})

	it('resets the title draft when the route swaps to a different object', async () => {
		const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never })
		const onTitleChange = vi.fn()
		const first = buildObjectResponse({ id: 'obj-a', title: 'First' })
		const second = buildObjectResponse({ id: 'obj-b', title: 'Second' })
		const { rerender } = render(
			<ObjectDetailIdentity {...identityProps} object={first} onTitleChange={onTitleChange} />,
			{ wrapper: makeWrapper() },
		)

		await user.click(screen.getByRole('heading', { level: 1, name: 'First' }))
		const input = screen.getByRole('textbox', { name: 'Item title' })
		await user.clear(input)
		await user.type(input, 'Edited but never blurred')

		rerender(
			<ObjectDetailIdentity {...identityProps} object={second} onTitleChange={onTitleChange} />,
		)

		// The swap drops back to the heading carrying the new object's title — the
		// abandoned draft must not follow it across, or blur would rename obj-b to
		// what was typed for obj-a.
		expect(screen.getByRole('heading', { level: 1, name: 'Second' })).toBeInTheDocument()
		expect(screen.queryByRole('textbox', { name: 'Item title' })).toBeNull()
		expect(onTitleChange).not.toHaveBeenCalled()
	})

	it('status dropdown offers the workspace statuses as checked options', async () => {
		const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never })
		const object = buildObjectResponse({ status: 'active' })
		render(<ObjectDetailIdentity {...identityProps} object={object} />, { wrapper: makeWrapper() })

		await user.click(screen.getByText('active'))
		const items = await screen.findAllByRole('option')
		expect(items.map((el) => el.textContent)).toEqual(['proposed', 'active', 'done'])
	})

	it('driver picker lists workspace members plus unassigned', async () => {
		const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never })
		const object = buildObjectResponse({ type: 'bet' })
		render(<ObjectDetailIdentity {...identityProps} object={object} />, { wrapper: makeWrapper() })

		await user.click(screen.getByText('Driver'))
		const items = await screen.findAllByRole('option')
		const labels = items.map((el) => el.textContent ?? '')
		expect(labels.some((l) => l.includes('Unassigned'))).toBe(true)
		expect(labels.some((l) => l.includes('Alice'))).toBe(true)
		expect(labels.some((l) => l.includes('Bob'))).toBe(true)
	})

	it('omits the PAUSED · UPGRADE chip when credits_state is ok', () => {
		const object = buildObjectResponse({ type: 'bet', status: 'active' })
		render(<ObjectDetailIdentity {...identityProps} object={object} creditsState="ok" />, {
			wrapper: makeWrapper(),
		})
		expect(screen.queryByText(/PAUSED · UPGRADE/)).toBeNull()
	})

	it('omits the PAUSED · UPGRADE chip on the unknown loading state', () => {
		const object = buildObjectResponse({ type: 'bet', status: 'active' })
		render(<ObjectDetailIdentity {...identityProps} object={object} creditsState="unknown" />, {
			wrapper: makeWrapper(),
		})
		expect(screen.queryByText(/PAUSED · UPGRADE/)).toBeNull()
	})

	it('renders the amber PAUSED · UPGRADE chip with a polite live region when empty', () => {
		const object = buildObjectResponse({ type: 'bet', status: 'active' })
		render(<ObjectDetailIdentity {...identityProps} object={object} creditsState="empty" />, {
			wrapper: makeWrapper(),
		})
		const chip = screen.getByRole('status', { name: /paused\. upgrade your plan/i })
		expect(chip).toBeInTheDocument()
		expect(chip).toHaveAttribute('aria-live', 'polite')
		expect(chip).toHaveTextContent('PAUSED · UPGRADE')
		// Top-up is closed: no credit wording, and it opens Billing like the sidebar Upgrade button.
		expect(chip).toHaveAttribute('href', '/$workspaceId/settings/billing')
		expect(chip.textContent).not.toMatch(/credit/i)
		expect(chip.getAttribute('title')).not.toMatch(/credit|top up/i)
		expect(chip.className).toMatch(/bg-warning/)
		expect(chip.className).not.toMatch(/border-(?!transparent)/)
	})

	it('says the same with the percent display on', () => {
		const object = buildObjectResponse({ type: 'bet', status: 'active' })
		render(
			<PlanPercentProvider value>
				<ObjectDetailIdentity {...identityProps} object={object} creditsState="empty" />
			</PlanPercentProvider>,
			{ wrapper: makeWrapper() },
		)
		const chip = screen.getByRole('status', { name: /paused\. upgrade your plan/i })
		expect(chip).toHaveTextContent('PAUSED · UPGRADE')
		expect(chip).toHaveAttribute('href', '/$workspaceId/settings/billing')
	})
})

describe('ObjectDetailBarActions overflow menu', () => {
	it('overflow menu exposes archive and delete actions', async () => {
		const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never })
		const object = buildObjectResponse({ type: 'bet' })
		const onDeleteRequest = vi.fn()
		const onArchiveRequest = vi.fn()
		render(
			<ObjectDetailBarActions
				{...baseProps}
				object={object}
				onDeleteRequest={onDeleteRequest}
				onArchiveRequest={onArchiveRequest}
			/>,
			{ wrapper: makeWrapper() },
		)

		await user.click(screen.getByRole('button', { name: /more actions/i }))
		expect(await screen.findByRole('menuitem', { name: /archive/i })).toBeInTheDocument()
		expect(screen.getByRole('menuitem', { name: /delete/i })).toBeInTheDocument()
	})
})

describe('ObjectDetailIdentity working badge', () => {
	const identityProps = {
		statuses: baseProps.statuses,
		members,
		workspaceId: 'ws-1',
		onStatusChange: vi.fn(),
		onDriverChange: vi.fn(),
	}

	beforeEach(() => {
		// The session has not loaded unless a test says so.
		useSessionMock.mockReturnValue({ data: undefined })
	})

	// One row per session state that counts as active, and what each must read as.
	it.each([
		['running', 'Running'],
		['snapshotting', 'Running'],
		['starting', 'Queued'],
		['pending', 'Queued'],
		['queued', 'Queued'],
	])('draws %s as %s', (state, label) => {
		const object = buildObjectResponse({ activeSessionId: 'sess-1', active_session_state: state })
		render(<ObjectDetailIdentity {...identityProps} object={object} />, { wrapper: makeWrapper() })
		expect(screen.getByText(label)).toBeInTheDocument()
	})

	it.each(['paused', 'completed', 'failed'])('draws nothing for a %s session', (state) => {
		const object = buildObjectResponse({ activeSessionId: 'sess-1', active_session_state: state })
		render(<ObjectDetailIdentity {...identityProps} object={object} />, { wrapper: makeWrapper() })
		expect(screen.queryByText('Running')).toBeNull()
		expect(screen.queryByText('Queued')).toBeNull()
	})

	it('draws nothing when the object has no active session', () => {
		const object = buildObjectResponse({ activeSessionId: null, active_session_state: null })
		render(<ObjectDetailIdentity {...identityProps} object={object} />, { wrapper: makeWrapper() })
		expect(screen.queryByText('Running')).toBeNull()
		expect(screen.queryByText('Queued')).toBeNull()
	})

	it('draws nothing when the session state did not hydrate', () => {
		const object = buildObjectResponse({ activeSessionId: 'sess-1', active_session_state: null })
		render(<ObjectDetailIdentity {...identityProps} object={object} />, { wrapper: makeWrapper() })
		expect(screen.queryByText('Running')).toBeNull()
		expect(screen.queryByText('Queued')).toBeNull()
	})

	it('links Running to the live session', () => {
		const object = buildObjectResponse({
			activeSessionId: 'sess-1',
			active_session_state: 'running',
		})
		render(<ObjectDetailIdentity {...identityProps} object={object} />, { wrapper: makeWrapper() })
		const link = screen.getByRole('link', { name: /running/i })
		expect(link).toHaveAttribute('href', '/$workspaceId/sessions/$sessionId')
	})

	it('reads "Running · 2m" and opens the Watch panel once the session has loaded', async () => {
		const user = userEvent.setup()
		useSessionMock.mockReturnValue({
			data: {
				id: 'sess-1',
				actorId: 'a-2',
				status: 'running',
				startedAt: new Date(Date.now() - 2 * 60_000 - 5_000).toISOString(),
				completedAt: null,
			},
		})
		const object = buildObjectResponse({
			activeSessionId: 'sess-1',
			active_session_state: 'running',
		})
		render(<ObjectDetailIdentity {...identityProps} object={object} />, { wrapper: makeWrapper() })
		const chip = screen.getByRole('button', { name: 'Status: Running' })
		// The time is on screen but hidden from assistive tech, so the live region does not
		// announce a new time every 30 seconds.
		// The spinner text and the hidden "Status:" label sit in the same text, and the gap between
		// "Running" and the time is flex spacing, not a space character.
		expect(chip).toHaveTextContent(/Running\s*· 2m/)
		expect(screen.getByText('· 2m')).toHaveAttribute('aria-hidden', 'true')
		expect(screen.queryByRole('link', { name: /running/i })).toBeNull()
		expect(screen.queryByRole('dialog')).toBeNull()
		await user.click(chip)
		expect(await screen.findByRole('dialog')).toBeInTheDocument()
	})

	it('keeps the Running chip, as a link, while the session has not loaded', () => {
		const object = buildObjectResponse({
			activeSessionId: 'sess-1',
			active_session_state: 'running',
		})
		render(<ObjectDetailIdentity {...identityProps} object={object} />, { wrapper: makeWrapper() })
		expect(screen.getByRole('link', { name: 'Status: Running' })).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: /running/i })).toBeNull()
	})

	it('shows Queued without a link, since no session is running yet', () => {
		const object = buildObjectResponse({
			activeSessionId: 'sess-1',
			active_session_state: 'queued',
		})
		render(<ObjectDetailIdentity {...identityProps} object={object} />, { wrapper: makeWrapper() })
		expect(screen.getByText('Queued')).toBeInTheDocument()
		expect(screen.queryByRole('link', { name: /queued/i })).toBeNull()
	})

	// The words sit in the chip's text, not in an aria-label: a label on a span with no role is
	// ignored by many screen readers, which would then read only "Queued".
	it('names the chip "Status: ..." in its text, inside a polite live region', () => {
		const { rerender } = render(
			<ObjectDetailIdentity
				{...identityProps}
				object={buildObjectResponse({ activeSessionId: 'sess-1', active_session_state: 'running' })}
			/>,
			{ wrapper: makeWrapper() },
		)
		const region = screen
			.getAllByRole('status')
			.find((el) => el.getAttribute('aria-live') === 'polite')
		expect(region).toBeDefined()
		expect(screen.getByRole('link', { name: 'Status: Running' })).toBeInTheDocument()

		rerender(
			<ObjectDetailIdentity
				{...identityProps}
				object={buildObjectResponse({ activeSessionId: 'sess-1', active_session_state: 'queued' })}
			/>,
		)
		const queued = screen.getByText('Queued')
		expect(queued).toHaveTextContent('Status: Queued')
		expect(queued).not.toHaveAttribute('aria-label')
	})

	it('sits after the status chip and before the owner chip', () => {
		const object = buildObjectResponse({
			status: 'active',
			activeSessionId: 'sess-1',
			active_session_state: 'running',
		})
		render(<ObjectDetailIdentity {...identityProps} object={object} />, { wrapper: makeWrapper() })
		const status = screen.getByText('active')
		const badge = screen.getByText('Running')
		const owner = screen.getByText('Driver')
		expect(status.compareDocumentPosition(badge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
		expect(badge.compareDocumentPosition(owner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
	})
})
