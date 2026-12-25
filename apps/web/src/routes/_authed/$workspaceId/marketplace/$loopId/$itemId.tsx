import { PageHeader } from '@/components/layout/page-header'
import { MarketplaceItemDetail } from '@/components/marketplace/marketplace-item-detail'
import { EmptyState } from '@/components/shared/empty-state'
import { Skeleton } from '@/components/shared/loading-skeleton'
import { RouteError } from '@/components/shared/route-error'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useInstalledLoops } from '@/hooks/use-installed-loops'
import { useInstalledMarketplaceItems, useMarketplaceLoop } from '@/hooks/use-marketplace-loops'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/_authed/$workspaceId/marketplace/$loopId/$itemId')({
	component: MarketplaceItemDetailRoute,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

function MarketplaceItemDetailRoute() {
	const { t } = useTranslation('leftovers')
	const { loopId, itemId } = Route.useParams()
	const { workspaceId } = useWorkspace()
	const { data, isLoading, isError } = useMarketplaceLoop(loopId)
	useDocumentTitle(data?.loop.name)
	const { data: installsData } = useInstalledLoops(workspaceId)
	const { data: installedItemsData } = useInstalledMarketplaceItems(workspaceId)

	const item = data?.items.find((i) => i.id === itemId)
	const install = installsData?.installs.find((row) => row.sourceLoopId === loopId)
	const installedEntity = installedItemsData?.items.find((i) => i.marketplace_item_id === itemId)

	if (isLoading && !data) {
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
				<EmptyState
					title={t('marketplace.error.itemLoadFailed')}
					description={t('marketplace.error.catalogRefresh')}
				/>
			</div>
		)
	}

	if (!data || !item) {
		return (
			<div className="max-w-3xl mx-auto">
				<EmptyState
					title={t('marketplace.notFound.title')}
					description={t('marketplace.notFound.description')}
				/>
			</div>
		)
	}

	return (
		<>
			<PageHeader scrollLocked />
			<MarketplaceItemDetail
				workspaceId={workspaceId}
				item={item}
				parentLoop={data.loop}
				install={install}
				installedEntity={installedEntity}
			/>
		</>
	)
}
