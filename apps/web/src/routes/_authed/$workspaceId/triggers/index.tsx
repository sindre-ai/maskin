import { PageHeader } from '@/components/layout/page-header'
import { CreatePicker } from '@/components/shared/create-picker'
import { EmptyState } from '@/components/shared/empty-state'
import { FilterTabs } from '@/components/shared/filter-tabs'
import { Skeleton } from '@/components/shared/loading-skeleton'
import { PageSearchInput } from '@/components/shared/page-search-input'
import { QueryStateError } from '@/components/shared/query-state'
import { RouteError } from '@/components/shared/route-error'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { TriggerRow } from '@/components/triggers/trigger-row'
import { Button } from '@/components/ui/button'
import { useActors } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useLoops } from '@/hooks/use-loops'
import { useTriggers, useUpdateTrigger } from '@/hooks/use-triggers'
import type { TriggerResponse } from '@/lib/api'
import { type TriggerStatusFilter, filterTriggers, splitTriggersByFlow } from '@/lib/triggers'
import { useWorkspace } from '@/lib/workspace-context'
import { usesItemDriverTarget } from '@maskin/shared'
import { createFileRoute } from '@tanstack/react-router'
import { Plus } from 'lucide-react'
import { useMemo, useState } from 'react'

/**
 * Settings -> Workspace tools -> Triggers: every trigger in the workspace, the
 * ones a flow owns and the ones that run on their own. The flows list shows the
 * second group too; this page is the one place that lists both.
 */
export const Route = createFileRoute('/_authed/$workspaceId/triggers/')({
	component: TriggersRoute,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

function TriggersRoute() {
	useDocumentTitle('Triggers')
	const { workspaceId } = useWorkspace()
	const canWrite = useCanWrite()
	const triggersQuery = useTriggers(workspaceId)
	const loopsQuery = useLoops(workspaceId)
	const { data: loops, isLoading: loopsLoading } = loopsQuery
	const { data: actors } = useActors(workspaceId)
	const updateTrigger = useUpdateTrigger(workspaceId)
	const [createOpen, setCreateOpen] = useState(false)

	const [status, setStatus] = useState<TriggerStatusFilter>('all')
	const [query, setQuery] = useState('')

	// The column only holds a placeholder when the trigger starts the item's driver.
	const agentFor = (trigger: TriggerResponse) =>
		usesItemDriverTarget(trigger.config)
			? undefined
			: actors?.find((a) => a.id === trigger.targetActorId)
	const agentNameFor = (trigger: TriggerResponse) =>
		agentFor(trigger)?.name ??
		(usesItemDriverTarget(trigger.config) ? "The item's driver" : 'Unknown')

	const allTriggers = useMemo(() => triggersQuery.data ?? [], [triggersQuery.data])
	const statusTabs = useMemo(
		() => [
			{ label: 'All', value: 'all' as TriggerStatusFilter, count: allTriggers.length },
			{
				label: 'Enabled',
				value: 'enabled' as TriggerStatusFilter,
				count: allTriggers.filter((t) => t.enabled).length,
			},
			{
				label: 'Disabled',
				value: 'disabled' as TriggerStatusFilter,
				count: allTriggers.filter((t) => !t.enabled).length,
			},
		],
		[allTriggers],
	)

	const { inFlows, standalone } = splitTriggersByFlow(
		filterTriggers(allTriggers, { status, query, agentName: agentNameFor }),
		loops ?? [],
	)
	const filtering = status !== 'all' || query.trim() !== ''

	const renderRow = (trigger: TriggerResponse) => {
		const agent = agentFor(trigger)
		return (
			<TriggerRow
				key={trigger.id}
				trigger={trigger}
				workspaceId={workspaceId}
				agentId={agent?.id}
				agentType={agent?.type}
				agentName={agentNameFor(trigger)}
				isToggling={updateTrigger.isPending}
				onToggleEnabled={(next) => {
					if (!canWrite) return
					updateTrigger.mutate({ id: trigger.id, data: { enabled: next } })
				}}
				v4Polish
			/>
		)
	}

	const loading = triggersQuery.isLoading || loopsLoading

	return (
		<div className="mx-auto w-full max-w-190">
			<PageHeader
				title="Triggers"
				subtitle="Schedule times are in Copenhagen time."
				crumb={{
					parentLabel: 'Settings',
					parentTo: '/$workspaceId/settings',
					parentParams: { workspaceId },
					label: 'Triggers',
				}}
				actions={
					<>
						<PageSearchInput value={query} onChange={setQuery} label="Search triggers" />
						<ViewerTooltip>
							<Button size="sm" disabled={!canWrite} onClick={() => setCreateOpen(true)}>
								<Plus size={14} aria-hidden />
								New trigger
							</Button>
						</ViewerTooltip>
					</>
				}
			/>
			{!loading && allTriggers.length > 0 && (
				<div className="mb-6 flex min-h-8 flex-nowrap items-center gap-2 overflow-x-auto md:flex-wrap md:overflow-visible">
					<FilterTabs
						variant="chip-outline"
						aria-label="Filter triggers by status"
						className="shrink-0 md:shrink md:flex-wrap md:overflow-visible"
						tabs={statusTabs}
						value={status}
						onChange={setStatus}
					/>
				</div>
			)}
			{loading ? (
				<div className="flex flex-col gap-2">
					<Skeleton className="h-16 w-full" />
					<Skeleton className="h-16 w-full" />
				</div>
			) : triggersQuery.isError ? (
				<QueryStateError
					title="Couldn't load triggers"
					error={triggersQuery.error ?? new Error('Something went wrong.')}
					onRetry={() => triggersQuery.refetch()}
				/>
			) : loopsQuery.isError ? (
				// Without the flows every trigger would read as "not tied to a flow".
				<QueryStateError
					title="Couldn't load flows"
					error={loopsQuery.error ?? new Error('Something went wrong.')}
					onRetry={() => loopsQuery.refetch()}
				/>
			) : (
				<div className="flex flex-col gap-8">
					<TriggerGroup
						title="In flows"
						emptyText={filtering ? 'No triggers match' : 'No flow has a trigger yet'}
					>
						{inFlows.map(renderRow)}
					</TriggerGroup>
					<TriggerGroup
						title="Not tied to a flow"
						emptyText={
							filtering
								? 'No triggers match'
								: 'Every trigger belongs to a flow. A trigger made from an agent or an event appears here.'
						}
					>
						{standalone.map(renderRow)}
					</TriggerGroup>
				</div>
			)}
			<CreatePicker open={createOpen} onOpenChange={setCreateOpen} defaultType="trigger" />
		</div>
	)
}

function TriggerGroup({
	title,
	emptyText,
	children,
}: {
	title: string
	emptyText: string
	children: React.ReactNode[]
}) {
	return (
		<section>
			<h2 className="px-2 pb-2 text-xs font-semibold text-foreground">{title}</h2>
			{children.length === 0 ? (
				<EmptyState title={emptyText} className="py-6" />
			) : (
				<div className="flex flex-col gap-2">{children}</div>
			)}
		</section>
	)
}
