import { EmptyState } from '@/components/shared/empty-state'
import { QueryState } from '@/components/shared/query-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useActors } from '@/hooks/use-actors'
import { useGateRecords } from '@/hooks/use-gate-records'
import { cn } from '@/lib/cn'
import { uiLocale } from '@/lib/ui-language'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { initiatorLabel, notRecorded, outcomeLabel } from './why-labels'

/**
 * Recent gate decisions, each opening its Why page. The Nobody watching filter keeps the runs no
 * person started: routine, agent and unknown. Unknown is never shown as a person.
 */
export function WhyList({ workspaceId }: { workspaceId: string }) {
	const { t } = useTranslation('leftovers')
	const [nobodyWatching, setNobodyWatching] = useState(false)
	const query = useGateRecords(workspaceId, nobodyWatching)
	const actors = useActors(workspaceId)
	const names = new Map((actors.data ?? []).map((a) => [a.id, a.name]))

	return (
		<div className="flex flex-col gap-4">
			<div className="flex items-center gap-2">
				<Button
					type="button"
					size="sm"
					variant={nobodyWatching ? 'default' : 'outline'}
					aria-pressed={nobodyWatching}
					onClick={() => setNobodyWatching((v) => !v)}
				>
					{t('home.why.nobodyWatching')}
				</Button>
				<span className="text-xs text-muted-foreground">{t('home.why.nobodyWatchingHint')}</span>
			</div>
			<QueryState
				query={{
					data: query.data,
					isLoading: query.isLoading,
					isError: query.isError,
					error: query.error,
					refetch: query.refetch,
					fetchStatus: query.fetchStatus,
				}}
				errorTitle={t('home.why.loadListFailed')}
				isEmpty={(data) => data.pages.every((p) => p.items.length === 0)}
				empty={
					<EmptyState
						title={nobodyWatching ? t('home.why.emptyNobodyWatching') : t('home.why.emptyNone')}
						description={t('home.why.emptyHint')}
					/>
				}
			>
				{(data) => (
					<div className="flex flex-col gap-2">
						{data.pages
							.flatMap((p) => p.items)
							.map((item) => (
								<Link
									key={item.eventId}
									to="/$workspaceId/why/$entityId"
									params={{ workspaceId, entityId: item.entityId }}
									className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border bg-card px-3 py-2.5 text-sm hover:bg-accent"
								>
									<span className="font-medium text-foreground">
										{item.outcome ? outcomeLabel(item.outcome) : notRecorded()}
									</span>
									<span className="text-muted-foreground">
										{item.agentId ? (names.get(item.agentId) ?? notRecorded()) : notRecorded()}
									</span>
									<span
										className={cn(
											'text-xs',
											item.nobodyWatching ? 'text-foreground' : 'text-muted-foreground',
										)}
									>
										{initiatorLabel(item.initiator)}
									</span>
									{item.rehearsed && <Badge variant="outline">{t('home.why.rehearsed')}</Badge>}
									<span className="ml-auto text-xs text-muted-foreground">
										{item.at ? new Date(item.at).toLocaleString(uiLocale()) : notRecorded()}
									</span>
								</Link>
							))}
						{query.hasNextPage && (
							<div>
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={query.isFetchingNextPage}
									onClick={() => query.fetchNextPage()}
								>
									{t('home.why.loadMore')}
								</Button>
							</div>
						)}
					</div>
				)}
			</QueryState>
		</div>
	)
}
