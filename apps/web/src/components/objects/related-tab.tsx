import { ActorAvatar } from '@/components/shared/actor-avatar'
import { AgentWorkingBadge } from '@/components/shared/agent-working-badge'
import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { RelativeTime } from '@/components/shared/relative-time'
import { TypeBadge } from '@/components/shared/type-badge'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { ButtonGroup } from '@/components/ui/button-group'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { useActors } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import { useMediaQuery } from '@/hooks/use-media-query'
import { useObjectFileAttachments } from '@/hooks/use-object-file-attachments'
import { useObjectGraph, useObjects } from '@/hooks/use-objects'
import { useCreateRelationship, useDeleteRelationship } from '@/hooks/use-relationships'
import { trackRelatedMapToggled } from '@/lib/analytics'
import type { ActorListItem, ObjectResponse, RelationshipResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { getStatusColor, getTypeColor, relationshipTypeLabel, statusLabel } from '@/lib/constants'
import { useWorkspace } from '@/lib/workspace-context'
import { Link } from '@tanstack/react-router'
import { Plus, X } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MimeTile, formatBytes } from './file-tile'
import { AddLinkForm, type LinkDirectionPill } from './linked-objects'
import { RelatedMap } from './related-map'
import {
	FILES_GROUP,
	type RelatedGroup,
	type RelatedGroupBy,
	type RelatedWorkRow,
	groupMergedRows,
	groupProgress,
	groupRowsBy,
	mergeRelatedRows,
	relatedGroupLabel,
	resolveRelatedRows,
	rowWorkState,
	unfinishedBlockerCount,
} from './related-tab-utils'

const DEFAULT_RELATIONSHIP_TYPES = ['informs', 'breaks_into', 'blocks', 'relates_to', 'duplicates']

// The pills the link picker offers, in reading order. `reversed` ones link the other way round.
const KNOWN_PILLS: (LinkDirectionPill & { base: string })[] = [
	{ id: 'breaks_into', label: 'Breaks into', type: 'breaks_into', base: 'breaks_into' },
	{ id: 'part_of', label: 'Part of', type: 'breaks_into', reversed: true, base: 'breaks_into' },
	{ id: 'blocks', label: 'Blocks', type: 'blocks', base: 'blocks' },
	{ id: 'blocked_by', label: 'Blocked by', type: 'blocks', reversed: true, base: 'blocks' },
	{ id: 'informs', label: 'Informs', type: 'informs', base: 'informs' },
	{ id: 'informed_by', label: 'Informed by', type: 'informs', reversed: true, base: 'informs' },
	{ id: 'relates_to', label: 'Relates to', type: 'relates_to', base: 'relates_to' },
	{ id: 'duplicates', label: 'Duplicates', type: 'duplicates', base: 'duplicates' },
]

function buildPills(relationshipTypes: string[]): LinkDirectionPill[] {
	const known = new Set(KNOWN_PILLS.map((p) => p.base))
	const pills: LinkDirectionPill[] = KNOWN_PILLS.filter((p) =>
		relationshipTypes.includes(p.base),
	).map(({ id, type, reversed }) => ({
		id,
		// The same names the group headings use, in the interface language.
		label: relatedGroupLabel(id),
		type,
		reversed,
	}))
	// A custom type has no known direction, so it keeps one pill with its own label.
	for (const type of relationshipTypes) {
		if (known.has(type) || type === 'attached') continue
		pills.push({ id: `custom:${type}`, label: relationshipTypeLabel(type), type })
	}
	return pills
}

/**
 * Related tab for the object detail page: a work view of what hangs off this item. Only groups
 * that have links are drawn, in a fixed order, with the direction in the group name (Breaks into
 * beside Part of). Breaks into carries a progress count, rows carry the owner and the live agent,
 * a strip says when something unfinished blocks this item, and a file or item linked twice is one
 * row with one removable chip per link. One Add button replaces the dashed buttons.
 */
export function RelatedTab({ object }: { object: ObjectResponse }) {
	const { t, i18n } = useTranslation('objects')
	// The headings and link names below are built from the language, so they are rebuilt on a switch.
	const language = i18n.language
	const { workspaceId, workspace } = useWorkspace()
	const {
		data: graph,
		isLoading: isGraphLoading,
		isError: isGraphError,
		refetch: refetchGraph,
	} = useObjectGraph(workspaceId, object.id)
	const { data: allObjects } = useObjects(workspaceId)
	const { data: actors } = useActors(workspaceId)
	const createRelationship = useCreateRelationship(workspaceId, object.id)
	const deleteRelationship = useDeleteRelationship(workspaceId, object.id)
	// null: closed. Otherwise the pill the picker opens on (unset for the Add button).
	const [picker, setPicker] = useState<{ pillId?: string } | null>(null)
	const [foldOpen, setFoldOpen] = useState(false)
	const [groupBy, setGroupBy] = useState<RelatedGroupBy>('relationship')
	const [view, setView] = useState<'list' | 'map'>('list')
	const [mapNodeId, setMapNodeId] = useState<string | null>(null)
	// The map needs room: below the md breakpoint it is off and the list stays.
	const canShowMap = useMediaQuery('(min-width: 768px)')
	const addButtonRef = useRef<HTMLButtonElement>(null)
	const uploadInputRef = useRef<HTMLInputElement>(null)
	// Set when "Link an item" opens the picker so the menu's close-focus (back to the Add
	// button) doesn't steal focus from the picker's search field.
	const pickerOpenedFromMenuRef = useRef(false)
	const canWrite = useCanWrite()
	const { upload, isUploading } = useObjectFileAttachments({
		workspaceId,
		objectId: object.id,
		objectType: object.type,
	})

	const settings = workspace.settings as Record<string, unknown>
	const relationshipTypes =
		(settings?.relationship_types as string[] | undefined) ?? DEFAULT_RELATIONSHIP_TYPES
	// biome-ignore lint/correctness/useExhaustiveDependencies: language rebuilds the translated names
	const pills = useMemo(() => buildPills(relationshipTypes), [relationshipTypes, language])

	const resolved = useMemo(
		() => resolveRelatedRows(graph, allObjects, object.id),
		[graph, allObjects, object.id],
	)
	const mergedRows = useMemo(() => mergeRelatedRows(resolved, object.id), [resolved, object.id])
	// biome-ignore lint/correctness/useExhaustiveDependencies: language rebuilds the translated headings
	const groups = useMemo(() => groupRowsBy(mergedRows, groupBy), [mergedRows, groupBy, language])
	const linkedCount = mergedRows.length
	// The Blocked by strip always reads the relationship view, whatever the lens.
	const blockerCount = useMemo(
		() => unfinishedBlockerCount(groupMergedRows(mergedRows)),
		[mergedRows],
	)
	const mapShown = view === 'map' && canShowMap
	const existingRelationships: RelationshipResponse[] = graph?.relationships ?? []

	const openUpload = () => uploadInputRef.current?.click()

	return (
		<div className="flex w-full min-w-0 flex-col gap-4 pt-3">
			{isGraphLoading ? (
				<ListSkeleton rows={3} />
			) : isGraphError ? (
				<div
					role="alert"
					className="rounded-xl border border-status-failed-text/30 bg-status-failed-bg px-4 py-3 text-status-failed-text"
				>
					<div className="text-sm font-semibold">{t('related.tab.loadFailed')}</div>
					<p className="mt-1 text-xs">{t('related.tab.requestFailed')}</p>
					<Button
						variant="outline"
						size="sm"
						className="mt-2 h-7 border-status-failed-text/30 text-[12px] text-status-failed-text"
						onClick={() => void refetchGraph()}
					>
						{t('shared:action.retry')}
					</Button>
				</div>
			) : (
				<>
					<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
						<span className="text-[12px] text-muted-foreground">
							{t('related.tab.linkedItems', { count: linkedCount })}
						</span>
						<div className="ml-auto flex items-center gap-2">
							{linkedCount > 0 && (
								<>
									{/* The map ignores Group by, so the control only shows with the list. */}
									{!mapShown && (
										<Select
											value={groupBy}
											onValueChange={(value) => setGroupBy(value as RelatedGroupBy)}
										>
											<SelectTrigger
												size="chip"
												aria-label={t('related.tab.groupBy')}
												className="h-7 w-auto gap-1.5 text-[12px]"
											>
												<span className="text-muted-foreground">{t('related.tab.groupBy')}</span>
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												<SelectItem value="relationship">
													{t('related.tab.groupBy.relationship')}
												</SelectItem>
												<SelectItem value="type">{t('related.tab.groupBy.type')}</SelectItem>
												<SelectItem value="status">{t('related.tab.groupBy.status')}</SelectItem>
											</SelectContent>
										</Select>
									)}
									{/* Below md the map is off, so the List/Map toggle has nothing to switch between. */}
									<ButtonGroup aria-label={t('related.tab.view')} className="hidden md:inline-flex">
										<Button
											type="button"
											variant="outline"
											size="sm"
											aria-pressed={!mapShown}
											onClick={() => setView('list')}
											className={cn('h-7 text-[12px]', !mapShown && 'bg-muted font-semibold')}
										>
											{t('related.tab.list')}
										</Button>
										<span
											title={canShowMap ? undefined : t('related.tab.mapNeedsWider')}
											className={cn('inline-flex', !canShowMap && 'hidden md:inline-flex')}
										>
											<Button
												type="button"
												variant="outline"
												size="sm"
												aria-pressed={mapShown}
												disabled={!canShowMap}
												onClick={() => {
													if (view === 'map') return
													setView('map')
													trackRelatedMapToggled({
														shown: true,
														linked_count: linkedCount,
														group_by: groupBy,
													})
												}}
												className={cn('h-7 text-[12px]', mapShown && 'bg-muted font-semibold')}
											>
												{t('related.tab.map')}
											</Button>
										</span>
									</ButtonGroup>
								</>
							)}
							<ViewerTooltip>
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<Button
											ref={addButtonRef}
											variant="outline"
											size="sm"
											disabled={!canWrite || isUploading}
											className="h-7 gap-1 text-[12px]"
										>
											<Plus size={13} aria-hidden="true" />
											{isUploading ? t('related.tab.uploading') : t('related.tab.add')}
										</Button>
									</DropdownMenuTrigger>
									<DropdownMenuContent
										align="end"
										onCloseAutoFocus={(e) => {
											if (pickerOpenedFromMenuRef.current) {
												e.preventDefault()
												pickerOpenedFromMenuRef.current = false
											}
										}}
									>
										<DropdownMenuItem
											onSelect={() => {
												pickerOpenedFromMenuRef.current = true
												setPicker({})
											}}
										>
											<div>
												<div className="text-[12.5px] font-medium">{t('related.tab.linkItem')}</div>
												<div className="text-[11px] text-muted-foreground">
													{t('related.tab.linkItemHint')}
												</div>
											</div>
										</DropdownMenuItem>
										<DropdownMenuItem onSelect={openUpload}>
											<div>
												<div className="text-[12.5px] font-medium">
													{t('related.tab.uploadFile')}
												</div>
												<div className="text-[11px] text-muted-foreground">
													{t('related.tab.uploadFileHint')}
												</div>
											</div>
										</DropdownMenuItem>
									</DropdownMenuContent>
								</DropdownMenu>
							</ViewerTooltip>
						</div>
					</div>

					{picker && (
						<AddLinkForm
							objectId={object.id}
							objectType={object.type}
							allObjects={allObjects ?? []}
							relationshipTypes={relationshipTypes}
							existingRelationships={existingRelationships}
							directionPills={pills}
							defaultPillId={picker.pillId}
							returnFocusRef={addButtonRef}
							onCreateRelationship={(data, context) =>
								createRelationship.mutate({
									...data,
									linkedTitle: context?.targetTitle,
									anchorTitle: object.title ?? undefined,
									source: 'relationships_tab_link_cta',
								})
							}
							onClose={() => setPicker(null)}
						/>
					)}

					{blockerCount > 0 && (
						<output className="flex flex-wrap items-center gap-x-2 rounded-xl bg-status-blocked-bg px-3 py-2 text-status-blocked-text">
							<span className="whitespace-nowrap text-[12.5px] font-semibold">
								{t('related.tab.blockedBy', { count: blockerCount })}
							</span>
							<span className="text-[12px]">
								{t('related.tab.cannotMove', { count: blockerCount })}
							</span>
						</output>
					)}

					{groups.length === 0 ? (
						<div className="rounded-xl border border-dashed border-border bg-muted/40 px-4 py-6 text-center">
							<div className="text-sm font-medium text-foreground">{t('related.tab.noLinks')}</div>
							<p className="mt-1 text-xs text-muted-foreground">{t('related.tab.noLinksHint')}</p>
							<div className="mt-3 flex flex-wrap items-center justify-center gap-2">
								<ViewerTooltip>
									<Button
										variant="outline"
										size="sm"
										disabled={!canWrite}
										onClick={() => setPicker({})}
									>
										{t('related.tab.linkItem')}
									</Button>
								</ViewerTooltip>
								<ViewerTooltip>
									<Button
										variant="outline"
										size="sm"
										disabled={!canWrite || isUploading}
										onClick={openUpload}
									>
										{t('related.tab.uploadFile')}
									</Button>
								</ViewerTooltip>
							</div>
						</div>
					) : mapShown ? (
						<RelatedMap
							object={object}
							rows={mergedRows}
							allObjects={allObjects}
							actors={actors}
							workspaceId={workspaceId}
							selectedId={mapNodeId}
							onSelect={setMapNodeId}
						/>
					) : (
						groups.map((group) => (
							<GroupSection
								key={group.key}
								group={group}
								relationshipView={groupBy === 'relationship'}
								workspaceId={workspaceId}
								actors={actors}
								canWrite={canWrite}
								foldOpen={foldOpen}
								onToggleFold={() => setFoldOpen((open) => !open)}
								onAdd={() =>
									group.key === FILES_GROUP ? openUpload() : setPicker({ pillId: group.key })
								}
								onRemove={(relId) => deleteRelationship.mutate(relId)}
							/>
						))
					)}
				</>
			)}

			<input
				ref={uploadInputRef}
				type="file"
				multiple
				className="hidden"
				onChange={(e) => {
					const picked = e.target.files
					if (picked?.length)
						void upload(Array.from(picked), { source: 'relationships_tab_upload_cta' })
					e.target.value = ''
				}}
			/>
		</div>
	)
}

function GroupSection({
	group,
	relationshipView,
	workspaceId,
	actors,
	canWrite,
	foldOpen,
	onToggleFold,
	onAdd,
	onRemove,
}: {
	group: RelatedGroup
	/** Grouped by relationship: the group says the link, so rows need no chip and the group has a plus. */
	relationshipView: boolean
	workspaceId: string
	actors: ActorListItem[] | undefined
	canWrite: boolean
	foldOpen: boolean
	onToggleFold: () => void
	onAdd: () => void
	onRemove: (relationshipId: string) => void
}) {
	const { t } = useTranslation('objects')
	const progress =
		relationshipView && group.key === 'breaks_into' ? groupProgress(group.rows) : null
	// Done rows fold away only where there is a progress count to explain them.
	const doneRows = progress ? group.rows.filter((row) => rowWorkState(row) === 'done') : []
	const shownRows =
		progress && !foldOpen ? group.rows.filter((r) => !doneRows.includes(r)) : group.rows

	return (
		<section aria-label={group.label}>
			<div className="mb-[7px] flex items-center gap-[7px]">
				<span className="font-mono text-[9.5px] font-bold uppercase tracking-[0.09em] text-muted-foreground">
					{group.label}
				</span>
				<span className="text-[10.5px] font-semibold tabular-nums text-border-strong">
					{group.rows.length}
				</span>
				{progress && (
					<span className="flex items-center gap-1.5">
						<span
							role="progressbar"
							aria-label={t('related.tab.progress')}
							aria-valuemin={0}
							aria-valuemax={progress.total}
							aria-valuenow={progress.done}
							tabIndex={-1}
							className="h-1 w-14 overflow-hidden rounded-full bg-muted"
						>
							<span
								className="block h-full rounded-full bg-brand"
								style={{ width: `${(progress.done / progress.total) * 100}%` }}
							/>
						</span>
						<span className="text-[11px] tabular-nums text-muted-foreground">
							{t('related.tab.progressDone', { done: progress.done, total: progress.total })}
						</span>
					</span>
				)}
				<div className="flex-1" />
				{relationshipView && (
					<ViewerTooltip>
						<button
							type="button"
							aria-label={t('related.tab.addTo', { group: group.label })}
							disabled={!canWrite}
							onClick={onAdd}
							className="rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
						>
							<Plus size={13} />
						</button>
					</ViewerTooltip>
				)}
			</div>
			<div className="overflow-hidden rounded-xl border border-border">
				{shownRows.map((row, index) => (
					<RelatedRow
						key={row.endpointId}
						row={row}
						first={index === 0}
						showChips={!relationshipView}
						workspaceId={workspaceId}
						actors={actors}
						canWrite={canWrite}
						onRemove={onRemove}
					/>
				))}
				{doneRows.length > 0 && (
					<button
						type="button"
						onClick={onToggleFold}
						className={cn(
							'w-full px-3 py-2 text-left text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
							shownRows.length > 0 && 'border-t border-border',
						)}
					>
						{foldOpen
							? t('related.tab.hideDone')
							: t('related.tab.showDone', { count: doneRows.length })}
					</button>
				)}
			</div>
		</section>
	)
}

function RelatedRow({
	row,
	first,
	showChips,
	workspaceId,
	actors,
	canWrite,
	onRemove,
}: {
	row: RelatedWorkRow
	first: boolean
	/** Always show the relationship chips, even for a row with one link (Type and Status views). */
	showChips: boolean
	workspaceId: string
	actors: ActorListItem[] | undefined
	canWrite: boolean
	onRemove: (relationshipId: string) => void
}) {
	const { t } = useTranslation('objects')
	const merged = row.edges.length > 1 || showChips
	const resolved = row.resolved
	const title =
		resolved.kind === 'file'
			? resolved.file.name
			: (resolved.object.title ?? t('related.tab.untitled'))

	const removeButton = (relationshipId: string, label: string, className?: string) => (
		<ViewerTooltip>
			<button
				type="button"
				aria-label={label}
				title={t('related.tab.removeLink')}
				disabled={!canWrite}
				onClick={() => onRemove(relationshipId)}
				className={cn(
					'relative z-[2] shrink-0 px-0.5 text-border transition-colors hover:text-destructive focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
					className,
				)}
			>
				<X size={13} />
			</button>
		</ViewerTooltip>
	)

	const chips = merged && (
		<div className="relative z-[2] flex flex-wrap items-center gap-1.5 basis-full pl-[17px] md:basis-auto md:pl-0">
			{row.edges.map((edge) => (
				<span
					key={edge.rel.id}
					className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 py-0.5 pl-2 pr-1 text-[10.5px] font-medium text-muted-foreground"
				>
					{edge.label}
					<button
						type="button"
						aria-label={t('related.tab.removeEdgeLink', { label: edge.label, title })}
						disabled={!canWrite}
						onClick={() => onRemove(edge.rel.id)}
						className="rounded-full p-0.5 text-border-strong transition-colors hover:text-destructive focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
					>
						<X size={10} />
					</button>
				</span>
			))}
		</div>
	)

	const rowClass = cn(
		'relative flex flex-wrap items-center gap-x-2.5 gap-y-1 px-3 py-2.5 transition-colors hover:bg-muted/40',
		!first && 'border-t border-border',
	)

	if (resolved.kind === 'file') {
		const file = resolved.file
		return (
			<div className={rowClass}>
				<div className="flex min-w-0 basis-full items-center gap-2.5 pr-6 md:flex-1 md:basis-0 md:pr-0">
					<MimeTile mimeType={file.mimeType} size="sm" />
					<span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-foreground">
						{file.name}
					</span>
					<span className="hidden shrink-0 truncate font-mono text-[10.5px] text-muted-foreground md:block">
						{file.mimeType} · {formatBytes(file.sizeBytes)}
					</span>
					<TypeBadge type="file" variant="mono" className="shrink-0 text-[8.5px]" />
				</div>
				<a
					href={file.url}
					target="_blank"
					rel="noreferrer"
					aria-label={file.name}
					className="absolute inset-0 z-[1]"
				>
					<span className="sr-only">{file.name}</span>
				</a>
				{!merged &&
					removeButton(
						row.edges[0].rel.id,
						t('related.tab.removeLinkTo', { title: file.name }),
						'absolute right-3 top-2.5 md:static',
					)}
				{chips}
			</div>
		)
	}

	const object = resolved.object
	const driver = object.driver ? actors?.find((a) => a.id === object.driver) : undefined
	return (
		<div className={rowClass}>
			<div className="flex min-w-0 basis-full items-center gap-2.5 pr-6 md:flex-1 md:basis-0 md:pr-0">
				<span
					aria-hidden="true"
					className={cn('size-[7px] shrink-0 rounded-[2px]', getTypeColor(object.type).bg)}
				/>
				<TypeBadge type={object.type} variant="mono" className="shrink-0 text-[8.5px]" />
				<span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-foreground">
					{title}
				</span>
			</div>
			<div className="flex shrink-0 items-center gap-2.5 pl-[17px] md:pl-0">
				{driver && (
					<ActorAvatar
						id={driver.id}
						name={driver.name}
						type={driver.type}
						size="sm"
						className="shrink-0"
					/>
				)}
				{/* A linked item an agent is working on right now says so in the status slot. */}
				{object.activeSessionId ? (
					<span className="relative z-[2] shrink-0">
						<AgentWorkingBadge sessionId={object.activeSessionId} workspaceId={workspaceId} />
					</span>
				) : (
					<span
						className={cn(
							'max-w-[150px] shrink-0 truncate text-[11px] font-semibold',
							getStatusColor(object.status).text,
						)}
					>
						{statusLabel(object.status)}
					</span>
				)}
				<RelativeTime
					date={object.updatedAt ?? object.createdAt}
					compact
					className="w-[38px] shrink-0 text-right text-[10px] uppercase tabular-nums text-border-strong"
				/>
			</div>
			{/* The link covers the row so the whole thing opens the item; the remove controls sit
			    above it so × still hits ×. */}
			<Link
				to="/$workspaceId/objects/$objectId"
				params={{ workspaceId, objectId: object.id }}
				aria-label={title}
				className="absolute inset-0 z-[1]"
			/>
			{!merged &&
				removeButton(
					row.edges[0].rel.id,
					t('related.tab.removeLinkTo', { title }),
					'absolute right-3 top-2.5 md:static',
				)}
			{chips}
		</div>
	)
}
