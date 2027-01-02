import { EmptyState } from '@/components/shared/empty-state'
import { QueryState } from '@/components/shared/query-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useDecisionTrail } from '@/hooks/use-decision-trail'
import type { DecisionTrailRow } from '@/lib/api'
import { Link } from '@tanstack/react-router'
import { DecisionTrailExport } from './decision-trail-export'
import {
	NOT_RECORDED,
	SELF_REPORTED_NOTE,
	SOURCE_LABEL,
	STATUS_LABEL,
	linkText,
	outcomeText,
} from './decision-trail-labels'

/**
 * Every decision record of the workspace, newest first: who decided, how it went, what followed
 * from it and where the record came from. The line at the top says what the record is not.
 */
export function DecisionTrailList({ workspaceId }: { workspaceId: string }) {
	const query = useDecisionTrail(workspaceId)
	const total = query.data?.pages[0]?.total ?? 0

	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<p className="max-w-xl text-sm text-muted-foreground">{SELF_REPORTED_NOTE}</p>
				<DecisionTrailExport workspaceId={workspaceId} disabled={total === 0} />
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
				errorTitle="Couldn't load the decisions"
				isEmpty={(data) => data.pages.every((p) => p.items.length === 0)}
				empty={
					<EmptyState
						title="No decisions recorded yet"
						description="Answer a decision card and the decision shows here."
					/>
				}
			>
				{(data) => (
					<div className="flex flex-col gap-2">
						{data.pages
							.flatMap((p) => p.items)
							.map((row) => (
								<DecisionRow key={row.id} row={row} workspaceId={workspaceId} />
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
									Load more
								</Button>
							</div>
						)}
					</div>
				)}
			</QueryState>
		</div>
	)
}

function DecisionRow({ row, workspaceId }: { row: DecisionTrailRow; workspaceId: string }) {
	const decider = row.deciderName
		? `${row.deciderName}${row.deciderType === 'agent' ? ' (agent)' : ''}`
		: NOT_RECORDED
	return (
		<div className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2.5 text-sm">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<Link
					to="/$workspaceId/objects/$objectId"
					params={{ workspaceId, objectId: row.id }}
					className="font-medium text-foreground hover:underline"
				>
					{row.title}
				</Link>
				<Badge variant="outline">{STATUS_LABEL[row.status] ?? row.status}</Badge>
				{row.source && <Badge variant="outline">{SOURCE_LABEL[row.source]}</Badge>}
				{row.selfReported && <Badge variant="secondary">Self-reported</Badge>}
				{row.colour && <Badge variant="outline">{row.colour}</Badge>}
				<span className="ml-auto text-xs text-muted-foreground">
					{new Date(row.createdAt).toLocaleDateString()}
				</span>
			</div>
			<div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
				<span>Decided by {decider}</span>
				<span>{outcomeText(row)}</span>
				{row.reviewDate && <span>Review {row.reviewDate}</span>}
			</div>
			<div className="text-xs text-muted-foreground">
				{row.links.length === 0 ? (
					<span>No actions linked yet</span>
				) : (
					<ul className="flex flex-wrap gap-x-3 gap-y-1">
						{row.links.map((link) => (
							<li key={`${link.type}:${link.id}`}>{linkText(link)}</li>
						))}
					</ul>
				)}
			</div>
		</div>
	)
}
