import { ActorAvatar } from '@/components/shared/actor-avatar'
import { TypeBadge } from '@/components/shared/type-badge'
import { useObjectGraph } from '@/hooks/use-objects'
import type { ActorListItem, ObjectResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { getStatusColor, getTypeColor, statusLabel } from '@/lib/constants'
import { Link } from '@tanstack/react-router'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import {
	type MapLaneKey,
	type RelatedMapLane,
	type RelatedWorkRow,
	buildRelatedMap,
	mergeRelatedRows,
	primaryGroupKey,
	relatedGroupLabel,
	resolveRelatedRows,
} from './related-tab-utils'

function rowTitle(row: RelatedWorkRow, untitled: string): string {
	return row.resolved.kind === 'file'
		? row.resolved.file.name
		: (row.resolved.object.title ?? untitled)
}

/** A link is drawn dashed in the blocked colour when it is a Blocked by link. */
function isBlockedBy(row: RelatedWorkRow): boolean {
	return primaryGroupKey(row) === 'blocked_by'
}

function MapNode({
	row,
	selected,
	onSelect,
}: {
	row: RelatedWorkRow
	selected: boolean
	onSelect: () => void
}) {
	const { t } = useTranslation('objects')
	const title = rowTitle(row, t('related.tab.untitled'))
	const type = row.resolved.kind === 'file' ? 'file' : row.resolved.object.type
	return (
		<button
			type="button"
			onClick={onSelect}
			aria-pressed={selected}
			title={`${relatedGroupLabel(primaryGroupKey(row))}: ${title}`}
			className={cn(
				'flex w-full min-w-0 items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
				selected
					? 'border-border-strong bg-muted'
					: 'border-border bg-background hover:bg-muted/40',
			)}
		>
			<span
				aria-hidden="true"
				className={cn('size-[7px] shrink-0 rounded-[2px]', getTypeColor(type).bg)}
			/>
			<span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-foreground">
				{title}
			</span>
		</button>
	)
}

function Connector({ dashed, blocked }: { dashed?: boolean; blocked?: boolean }) {
	return (
		<span
			aria-hidden="true"
			className={cn(
				'hidden h-0 w-5 shrink-0 border-t lg:block',
				blocked ? 'border-status-blocked-text' : 'border-border-strong',
				(dashed || blocked) && 'border-dashed',
			)}
		/>
	)
}

function Lane({
	lane,
	title,
	side,
	selectedId,
	onSelect,
}: {
	lane: RelatedMapLane
	title: string
	/** Which side of the centre the connector sits on. Lanes below the centre draw none. */
	side: 'left' | 'right' | 'none'
	selectedId: string | null
	onSelect: (id: string) => void
}) {
	const { t } = useTranslation('objects')
	if (lane.nodes.length === 0) return null
	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			<span className="font-mono text-[9.5px] font-bold uppercase tracking-[0.09em] text-muted-foreground">
				{title}
			</span>
			{lane.nodes.map((row) => (
				<div key={row.endpointId} className="flex min-w-0 items-center">
					<div className="min-w-0 flex-1">
						<MapNode
							row={row}
							selected={selectedId === row.endpointId}
							onSelect={() => onSelect(row.endpointId)}
						/>
					</div>
					{side === 'left' && <Connector blocked={isBlockedBy(row)} />}
					{side === 'right' && <Connector />}
				</div>
			))}
			{lane.more > 0 && (
				<span className="text-[11px] text-muted-foreground">
					{t('related.map.moreInList', { count: lane.more })}
				</span>
			)}
		</div>
	)
}

/**
 * One hop around this item: incoming links on the left, outgoing on the right, symmetric links and
 * files underneath. Selecting a node opens a panel under the map with that node's own other links,
 * loaded with one request at that moment and not on page load.
 */
export function RelatedMap({
	object,
	rows,
	allObjects,
	actors,
	workspaceId,
	selectedId,
	onSelect,
}: {
	object: ObjectResponse
	rows: RelatedWorkRow[]
	allObjects: ObjectResponse[] | undefined
	actors: ActorListItem[] | undefined
	workspaceId: string
	selectedId: string | null
	onSelect: (id: string | null) => void
}) {
	const { t } = useTranslation('objects')
	const lanes = useMemo(() => buildRelatedMap(rows), [rows])
	const laneTitles: Record<MapLaneKey, string> = {
		incoming: t('related.map.incoming'),
		outgoing: t('related.map.outgoing'),
		sideways: t('related.map.sideways'),
		files: t('related.group.files'),
	}
	const selected = rows.find((row) => row.endpointId === selectedId) ?? null
	const toggle = (id: string) => onSelect(id === selectedId ? null : id)

	return (
		<div className="flex flex-col gap-3">
			<div className="rounded-xl border border-border p-3">
				<div className="grid grid-cols-1 items-center gap-y-4 lg:grid-cols-[1fr_minmax(0,1.1fr)_1fr]">
					<div className="min-w-0 max-lg:empty:hidden">
						<Lane
							lane={lanes.incoming}
							title={laneTitles.incoming}
							side="left"
							selectedId={selectedId}
							onSelect={toggle}
						/>
					</div>
					<div className="flex min-w-0 items-center gap-2 rounded-lg border-2 border-border-strong bg-muted/40 px-3 py-2">
						<TypeBadge type={object.type} variant="mono" className="shrink-0 text-[8.5px]" />
						<span className="min-w-0 flex-1 truncate text-[12.5px] font-bold text-foreground">
							{object.title ?? t('related.tab.untitled')}
						</span>
					</div>
					<div className="min-w-0 max-lg:empty:hidden">
						<Lane
							lane={lanes.outgoing}
							title={laneTitles.outgoing}
							side="right"
							selectedId={selectedId}
							onSelect={toggle}
						/>
					</div>
					{(lanes.sideways.nodes.length > 0 || lanes.files.nodes.length > 0) && (
						<div className="col-span-1 grid grid-cols-1 gap-4 lg:col-span-3 border-t border-border pt-3 md:grid-cols-2">
							<Lane
								lane={lanes.sideways}
								title={laneTitles.sideways}
								side="none"
								selectedId={selectedId}
								onSelect={toggle}
							/>
							<Lane
								lane={lanes.files}
								title={laneTitles.files}
								side="none"
								selectedId={selectedId}
								onSelect={toggle}
							/>
						</div>
					)}
				</div>
			</div>
			{selected && (
				<NodePanel
					row={selected}
					ownerId={object.id}
					allObjects={allObjects}
					actors={actors}
					workspaceId={workspaceId}
				/>
			)}
		</div>
	)
}

function NodePanel({
	row,
	ownerId,
	allObjects,
	actors,
	workspaceId,
}: {
	row: RelatedWorkRow
	ownerId: string
	allObjects: ObjectResponse[] | undefined
	actors: ActorListItem[] | undefined
	workspaceId: string
}) {
	const { t } = useTranslation('objects')
	const resolved = row.resolved
	const isObject = resolved.kind === 'object'
	// The one extra request: this node's own links, fetched when the node is selected.
	const { data: graph, isLoading } = useObjectGraph(workspaceId, row.endpointId, {
		enabled: isObject,
	})
	const others = useMemo(
		() =>
			isObject
				? mergeRelatedRows(
						resolveRelatedRows(graph, allObjects, row.endpointId),
						row.endpointId,
					).filter((r) => r.endpointId !== ownerId)
				: [],
		[graph, allObjects, row.endpointId, ownerId, isObject],
	)

	if (!isObject) {
		return (
			<div className="rounded-xl border border-border px-3 py-2.5 text-[12px]">
				<div className="flex items-center gap-2">
					<TypeBadge type="file" variant="mono" className="text-[8.5px]" />
					<a
						href={resolved.file.url}
						target="_blank"
						rel="noreferrer"
						className="min-w-0 flex-1 truncate font-semibold text-foreground hover:underline"
					>
						{resolved.file.name}
					</a>
				</div>
			</div>
		)
	}

	const object = resolved.object
	const driver = object.driver ? actors?.find((a) => a.id === object.driver) : undefined
	return (
		<div className="rounded-xl border border-border px-3 py-2.5">
			<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
				<TypeBadge type={object.type} variant="mono" className="shrink-0 text-[8.5px]" />
				<Link
					to="/$workspaceId/objects/$objectId"
					params={{ workspaceId, objectId: object.id }}
					className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-foreground hover:underline"
				>
					{object.title ?? t('related.tab.untitled')}
				</Link>
				{driver && (
					<span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
						<ActorAvatar
							id={driver.id}
							name={driver.name}
							type={driver.type}
							size="sm"
							className="shrink-0"
						/>
						{driver.name}
					</span>
				)}
				<span className={cn('text-[11px] font-semibold', getStatusColor(object.status).text)}>
					{statusLabel(object.status)}
				</span>
			</div>
			<div className="mt-2 border-t border-border pt-2">
				<span className="font-mono text-[9.5px] font-bold uppercase tracking-[0.09em] text-muted-foreground">
					{t('related.map.otherLinks')}
				</span>
				{isLoading ? (
					<p className="mt-1 text-[11.5px] text-muted-foreground">{t('shared:state.loading')}</p>
				) : others.length === 0 ? (
					<p className="mt-1 text-[11.5px] text-muted-foreground">
						{t('related.map.noOtherLinks')}
					</p>
				) : (
					<ul className="mt-1 flex flex-col gap-1">
						{others.map((other) => (
							<li key={other.endpointId} className="flex min-w-0 items-center gap-2 text-[12px]">
								<span className="w-[84px] shrink-0 truncate text-[11px] text-muted-foreground">
									{other.edges[0].label}
								</span>
								<span className="min-w-0 flex-1 truncate text-foreground">
									{rowTitle(other, t('related.tab.untitled'))}
								</span>
								{other.resolved.kind === 'object' && (
									<span
										className={cn(
											'shrink-0 text-[10.5px] font-semibold',
											getStatusColor(other.resolved.object.status).text,
										)}
									>
										{statusLabel(other.resolved.object.status)}
									</span>
								)}
							</li>
						))}
					</ul>
				)}
			</div>
		</div>
	)
}
