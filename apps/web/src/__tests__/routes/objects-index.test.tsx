import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { buildWorkspaceWithRole } from '../factories'

const listState = vi.hoisted(() => ({
	isLoading: false,
	isError: false,
	type: undefined as string | undefined,
}))

vi.mock('@/lib/back-nav-tracker', () => ({
	consumeArrivalNavType: vi.fn(),
	initBackNavTracker: vi.fn(),
}))

vi.mock('@/lib/analytics', async () => {
	const actual = await vi.importActual<typeof import('@/lib/analytics')>('@/lib/analytics')
	return {
		...actual,
		trackObjectsListArrived: vi.fn(),
		trackObjectsListGroupToggled: vi.fn(),
		trackEvent: vi.fn(),
	}
})

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../mocks/router')
	return {
		...mockTanStackRouter(),
		createFileRoute: () => (options: Record<string, unknown>) => options,
		useSearch: () => ({
			type: listState.type,
			status: undefined,
			driver: undefined,
			sort: 'createdAt',
			order: 'desc',
			q: undefined,
			groupBy: undefined,
		}),
		useNavigate: () => vi.fn(),
	}
})

vi.mock('@/components/objects/items-more-menu', () => ({ ItemsMoreMenu: () => null }))

vi.mock('@/lib/workspace-context', async (importOriginal) => ({
	// Keep the real WorkspaceContext: useCanWrite reads it directly.
	...(await importOriginal<typeof import('@/lib/workspace-context')>()),
	useWorkspace: () => ({
		workspaceId: 'ws-1',
		workspace: buildWorkspaceWithRole({ settings: {} }),
	}),
}))

vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({ data: [] }),
}))

vi.mock('@/hooks/use-enabled-modules', () => ({
	useEnabledModules: () => [],
}))

vi.mock('@/hooks/use-custom-extensions', () => ({
	useCustomExtensions: () => [],
}))

vi.mock('@maskin/module-sdk', () => ({
	getEnabledObjectTypeTabs: () => [],
	getAllWebModules: () => [],
}))

vi.mock('@tanstack/react-query', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@tanstack/react-query')>()
	return {
		...actual,
		useQuery: (options: { queryKey?: readonly unknown[] }) => ({
			data:
				options?.queryKey?.[0] === 'notifications' || options?.queryKey?.[0] === 'files'
					? []
					: { columns: [] },
			isLoading: false,
			isSuccess: true,
			isError: false,
		}),
		useInfiniteQuery: () => ({
			data: { pages: [[]] },
			hasNextPage: false,
			isFetchingNextPage: false,
			isError: listState.isError,
			fetchNextPage: vi.fn(),
			isLoading: listState.isLoading,
		}),
		useQueryClient: () => ({
			invalidateQueries: vi.fn(),
			getQueriesData: vi.fn(() => []),
			setQueryData: vi.fn(),
			removeQueries: vi.fn(),
			cancelQueries: vi.fn(),
		}),
		useMutation: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
	}
})

vi.mock('@/hooks/use-objects', async () => ({
	...(await import('./objects-facets-mock')).facetHookMocks,
	useBulkUpdateObjects: () => ({ mutate: vi.fn() }),
	useBulkResultHandlers: () => ({ reportBulkResult: vi.fn(), retainOnlyFailed: vi.fn() }),
}))

vi.mock('@/hooks/use-user-display-settings', () => ({
	useUserDisplaySettings: () => ({ data: null, isSuccess: true }),
	useUpdateUserDisplaySettings: () => ({ mutate: vi.fn() }),
}))

vi.mock('@/components/files/files-list', () => ({
	FilesList: () => <div data-testid="files-list" />,
}))

vi.mock('@/components/objects/bulk-action-bar', () => ({
	BulkActionBar: () => null,
}))

vi.mock('@/components/layout/page-header', () => ({
	PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}))

vi.mock('@/components/objects/list/list-view', () => ({
	ListView: () => <div data-testid="list-view" />,
}))

vi.mock('@/components/objects/data-table/data-table-toolbar', () => ({
	DataTableToolbar: () => <div data-testid="data-table-toolbar" />,
}))

vi.mock('@/components/objects/data-table/columns', () => ({
	getStaticColumns: () => [],
}))

vi.mock('@/components/objects/data-table/dynamic-columns', () => ({
	getDynamicColumns: () => [],
}))

vi.mock('@/components/imports/import-dialog', () => ({
	ImportDialog: () => null,
}))

vi.mock('@/hooks/use-imports', () => ({
	useImportToast: () => ({ startTracking: vi.fn() }),
}))

vi.mock('@/components/shared/route-error', () => ({
	RouteError: () => <div>Error</div>,
}))

vi.mock('@/components/shared/create-picker', () => ({
	CreatePicker: () => null,
	isCreateShortcut: () => false,
}))

vi.mock('@/lib/api', () => ({
	api: { objects: { list: vi.fn(), search: vi.fn() }, notifications: { list: vi.fn() } },
}))

vi.mock('@/lib/query-keys', () => ({
	queryKeys: {
		files: {
			all: (workspaceId: string) => ['files', workspaceId],
			tags: (workspaceId: string) => ['files', workspaceId, 'tags'],
		},
		objects: {
			list: (workspaceId: string, filters?: unknown) => ['objects', workspaceId, 'list', filters],
			listInfinite: () => ['objects'],
			board: () => ['objects', 'board'],
		},
		relationships: {
			all: (workspaceId: string) => ['relationships', workspaceId],
		},
		imports: { detail: (id: string) => ['imports', 'detail', id] },
		notifications: {
			all: (workspaceId: string) => ['notifications', workspaceId],
			list: (workspaceId: string, filters?: Record<string, unknown>) => [
				'notifications',
				workspaceId,
				'list',
				filters,
			],
			detail: (id: string) => ['notifications', 'detail', id],
		},
		userDisplaySettings: {
			detail: (workspaceId: string, objectType: string) => [
				'user-display-settings',
				workspaceId,
				objectType,
			],
			list: (workspaceId: string) => ['user-display-settings', workspaceId],
		},
	},
}))

import { Route } from '@/routes/_authed/$workspaceId/objects/index'

const RouteOptions = Route as unknown as {
	component: React.FC
	validateSearch: (input: Record<string, unknown>) => Record<string, unknown>
}
const ObjectsPageComponent = RouteOptions.component
const ObjectsPage = ObjectsPageComponent

describe('validateSearch', () => {
	it('returns defaults for missing params', () => {
		const result = RouteOptions.validateSearch({})
		expect(result).toEqual({
			type: undefined,
			status: undefined,
			driver: undefined,
			sort: 'updatedAt',
			order: 'desc',
			q: undefined,
			groupBy: 'none',
		})
	})

	it('parses all search param types correctly', () => {
		const result = RouteOptions.validateSearch({
			type: 'bet',
			status: 'active',
			driver: 'actor-1',
			sort: 'title',
			order: 'asc',
			q: 'search term',
			groupBy: 'status',
		})
		expect(result).toEqual({
			type: 'bet',
			status: 'active',
			driver: 'actor-1',
			sort: 'title',
			order: 'asc',
			q: 'search term',
			groupBy: 'status',
		})
	})

	it('defaults order to desc for invalid values', () => {
		const result = RouteOptions.validateSearch({ order: 'invalid' })
		expect(result.order).toBe('desc')
	})

	it('ignores non-string values', () => {
		const result = RouteOptions.validateSearch({ type: 123, status: true, q: null })
		expect(result.type).toBeUndefined()
		expect(result.status).toBeUndefined()
		expect(result.q).toBeUndefined()
	})

	it('coerces number/boolean metadata.<field> values to strings instead of dropping them', () => {
		// The router's default search parser JSON-parses query values, so a
		// bare `metadata.priority=5` or `metadata.active=true` (e.g. from a
		// hand-typed or externally-built URL) arrives here as a number/boolean.
		const result = RouteOptions.validateSearch({
			'metadata.priority': 5,
			'metadata.active': true,
			'metadata.region': 'emea',
		})
		expect(result['metadata.priority']).toBe('5')
		expect(result['metadata.active']).toBe('true')
		expect(result['metadata.region']).toBe('emea')
	})
})

describe('ObjectsPage', () => {
	it('renders list view and toolbar', () => {
		render(<ObjectsPage />)
		expect(screen.getByTestId('list-view')).toBeInTheDocument()
		expect(screen.getByTestId('data-table-toolbar')).toBeInTheDocument()
	})
})

describe('ObjectsPage mount-effect arrival event', () => {
	beforeEach(async () => {
		const { trackObjectsListArrived } = await import('@/lib/analytics')
		const { consumeArrivalNavType } = await import('@/lib/back-nav-tracker')
		vi.mocked(trackObjectsListArrived).mockClear()
		vi.mocked(consumeArrivalNavType).mockReset()
		listState.isLoading = false
		listState.isError = false
		listState.type = undefined
	})

	it('fires objects_list_arrived with nav_type=back and objectType=null when the mount was a browser back-nav on the All tab', async () => {
		const { consumeArrivalNavType } = await import('@/lib/back-nav-tracker')
		const { trackObjectsListArrived } = await import('@/lib/analytics')
		vi.mocked(consumeArrivalNavType).mockReturnValue('back')

		render(<ObjectsPage />)

		expect(trackObjectsListArrived).toHaveBeenCalledTimes(1)
		expect(trackObjectsListArrived).toHaveBeenCalledWith({
			nav_type: 'back',
			objectType: null,
			duration_ms: expect.any(Number),
		})
	})

	it('fires objects_list_arrived on every mount, including direct (URL-bar) and link (SPA nav) landings', async () => {
		const { consumeArrivalNavType } = await import('@/lib/back-nav-tracker')
		const { trackObjectsListArrived } = await import('@/lib/analytics')

		vi.mocked(consumeArrivalNavType).mockReturnValue('direct')
		const { unmount } = render(<ObjectsPage />)
		expect(trackObjectsListArrived).toHaveBeenCalledTimes(1)
		expect(trackObjectsListArrived).toHaveBeenLastCalledWith({
			nav_type: 'direct',
			objectType: null,
			duration_ms: expect.any(Number),
		})
		unmount()

		vi.mocked(consumeArrivalNavType).mockReturnValue('link')
		render(<ObjectsPage />)
		expect(trackObjectsListArrived).toHaveBeenCalledTimes(2)
		expect(trackObjectsListArrived).toHaveBeenLastCalledWith({
			nav_type: 'link',
			objectType: null,
			duration_ms: expect.any(Number),
		})
	})

	it('waits for the list to settle, then sends duration_ms from the first render, once', async () => {
		const { consumeArrivalNavType } = await import('@/lib/back-nav-tracker')
		const { trackObjectsListArrived } = await import('@/lib/analytics')
		vi.mocked(consumeArrivalNavType).mockReturnValue('link')
		const now = vi.spyOn(performance, 'now')

		try {
			now.mockReturnValue(1000)
			listState.isLoading = true
			const { rerender } = render(<ObjectsPage />)
			expect(trackObjectsListArrived).not.toHaveBeenCalled()

			now.mockReturnValue(1250)
			listState.isLoading = false
			rerender(<ObjectsPage />)
			now.mockReturnValue(9000)
			rerender(<ObjectsPage />)

			expect(trackObjectsListArrived).toHaveBeenCalledTimes(1)
			expect(trackObjectsListArrived).toHaveBeenCalledWith({
				nav_type: 'link',
				objectType: null,
				duration_ms: 250,
			})
		} finally {
			now.mockRestore()
		}
	})

	it('counts a first list mount deep into the session from the list, not from page load', async () => {
		const { consumeArrivalNavType } = await import('@/lib/back-nav-tracker')
		const { trackObjectsListArrived } = await import('@/lib/analytics')
		vi.mocked(consumeArrivalNavType).mockReturnValue('direct')
		const now = vi.spyOn(performance, 'now')

		try {
			// The page loaded ten minutes ago; the list takes 300 ms.
			now.mockReturnValue(600_000)
			listState.isLoading = true
			const { rerender } = render(<ObjectsPage />)
			now.mockReturnValue(600_300)
			listState.isLoading = false
			rerender(<ObjectsPage />)

			expect(trackObjectsListArrived).toHaveBeenCalledWith({
				nav_type: 'direct',
				objectType: null,
				duration_ms: 300,
			})
		} finally {
			now.mockRestore()
		}
	})

	it('leaves duration_ms out when the list failed to load', async () => {
		const { consumeArrivalNavType } = await import('@/lib/back-nav-tracker')
		const { trackObjectsListArrived } = await import('@/lib/analytics')
		vi.mocked(consumeArrivalNavType).mockReturnValue('link')
		listState.isError = true

		render(<ObjectsPage />)

		expect(trackObjectsListArrived).toHaveBeenCalledWith({ nav_type: 'link', objectType: null })
	})

	it('leaves duration_ms out on the Files tab, where no object list loads', async () => {
		const { consumeArrivalNavType } = await import('@/lib/back-nav-tracker')
		const { trackObjectsListArrived } = await import('@/lib/analytics')
		vi.mocked(consumeArrivalNavType).mockReturnValue('link')
		listState.type = 'file'

		render(<ObjectsPage />)

		expect(trackObjectsListArrived).toHaveBeenCalledTimes(1)
		expect(trackObjectsListArrived).toHaveBeenCalledWith({ nav_type: 'link', objectType: 'file' })
	})
})
