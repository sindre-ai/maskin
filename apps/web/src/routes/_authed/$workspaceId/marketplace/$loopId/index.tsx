import { EmptyState } from '@/components/shared/empty-state'
import { Skeleton } from '@/components/shared/loading-skeleton'
import { QueryStateError } from '@/components/shared/query-state'
import { RouteError } from '@/components/shared/route-error'
import { useMarketplaceLoop } from '@/hooks/use-marketplace-loops'
import { Navigate, createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authed/$workspaceId/marketplace/$loopId/')({
	component: MarketplaceLoopDetailRoute,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

// The in-app flow page is retired. Old links (chats, emails) to it land on the install page
// for the same flow, which signs in, picks the workspace and installs in one press.
function MarketplaceLoopDetailRoute() {
	const { loopId } = Route.useParams()
	const { data, isLoading, isError, error, refetch } = useMarketplaceLoop(loopId)

	if (data) return <Navigate to="/install/$slug" params={{ slug: data.loop.slug }} replace />

	if (isLoading) {
		return (
			<div className="max-w-3xl mx-auto space-y-4">
				<Skeleton className="h-8 w-64" />
				<Skeleton className="h-4 w-full max-w-96" />
				<Skeleton className="h-32 w-full" />
			</div>
		)
	}

	if (isError) {
		return (
			<div className="max-w-3xl mx-auto">
				<QueryStateError
					title="Couldn't load this flow"
					error={error ?? new Error('Something went wrong loading the catalog.')}
					onRetry={() => refetch()}
				/>
			</div>
		)
	}

	return (
		<div className="max-w-3xl mx-auto">
			<EmptyState
				title="Not found"
				description="This marketplace item may have been removed from the catalog."
			/>
		</div>
	)
}
