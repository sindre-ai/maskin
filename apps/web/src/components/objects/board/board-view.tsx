import type { DisplayPanelColumn } from '@/components/objects/data-table/display-panel'
import { EmptyState } from '@/components/shared/empty-state'
import { QueryStateError } from '@/components/shared/query-state'
import { useCanWrite } from '@/hooks/use-can-write'
import { useBulkUpdateObjects } from '@/hooks/use-objects'
import { api } from '@/lib/api'
import type {
	ActorListItem,
	BoardObjectColumn,
	BulkUpdateObjectsInput,
	NotificationResponse,
	ObjectResponse,
} from '@/lib/api'
import { cn } from '@/lib/cn'
import { errorSentence } from '@/lib/error-sentence'
import i18n from '@/lib/i18n'
import { statusPhrase } from '@/lib/items-filter-bar'
import { NO_VALUE_GROUP, getObjectGroupValue } from '@/lib/objects-grouping'
import {
	type CollisionDetection,
	DndContext,
	type DragEndEvent,
	type DragOverEvent,
	DragOverlay,
	MeasuringStrategy,
	PointerSensor,
	closestCenter,
	pointerWithin,
	useDroppable,
	useSensor,
	useSensors,
} from '@dnd-kit/core'
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import type { VisibilityState } from '@tanstack/react-table'
import {
	type PointerEvent,
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { BoardCard } from './board-card'
import { deriveColumns } from './derive-columns'

interface BoardViewProps {
	objectType: string
	/** Narrows the cards each column renders, for the filter axes that have no
	 *  server-side equivalent (starred, recency buckets, attention). Without it
	 *  a chip set in List would silently stop applying the moment the user
	 *  switched to Board, while still rendering as active in the toolbar. */
	clientFilter?: (object: ObjectResponse) => boolean
	objects?: ObjectResponse[]
	columns?: BoardObjectColumn[]
	boardParams?: Record<string, string>
	pageSize?: number
	statusesByType: Record<string, string[] | undefined>
	workspaceId: string
	actors?: ActorListItem[]
	isLoading?: boolean
	isError?: boolean
	error?: Error | null
	selectedIds?: string[]
	onObjectSelectionChange?: (id: string, selected: boolean) => void
	onObjectRangeSelectionChange?: (ids: string[]) => void
	sort?: string
	order?: 'asc' | 'desc'
	groupBy?: string
	displayColumns?: DisplayPanelColumn[]
	columnVisibility?: VisibilityState
	onManualOrderChange?: () => void
	/** Pending asks keyed by the object they target — drives the column's
	 *  "N NEED YOU" chip and each card's "Waiting on you" pill (mockup 977, 984). */
	asksByObjectId?: Map<string, NotificationResponse>
	/** Move a single object to the next column via the card's `→` (mockup 983). */
	onAdvance?: (objectId: string, status: string) => void
}

const BOARD_MANUAL_SORT = 'boardOrder'
const SKELETON_CARDS_PER_COLUMN = 2
const LONG_PRESS_MS = 500
const LONG_PRESS_MOVE_TOLERANCE = 8
// Horizontal autoscroll during a card drag. `AUTOSCROLL_EDGE_PX` is the width
// of the hot zone at each edge of the board container; `AUTOSCROLL_MAX_SPEED`
// is the peak px-per-frame when the pointer sits at the very edge. dnd-kit's
// built-in autoscroll only advances under a native scroll observer, which
// doesn't fire under Playwright's stepwise `mouse.move` — hence a hand-rolled
// rAF loop that runs while `activeObject` is truthy.
const AUTOSCROLL_EDGE_PX = 60
const AUTOSCROLL_MAX_SPEED = 18
type PendingBoardPatch = Pick<BulkUpdateObjectsInput['patch'], 'status' | 'driver' | 'metadata'>
interface DragPreview {
	groupValue: string
	insertIndex: number
}

const pointerFirstCollisionDetection: CollisionDetection = (args) => {
	const pointerCollisions = pointerWithin(args)
	return pointerCollisions.length > 0 ? pointerCollisions : closestCenter(args)
}

// A column's name: the status without its underscores, in the interface language. A group of
// the "No value" kind has its own wording.
function humanizeStatus(status: string) {
	if (status === NO_VALUE_GROUP) {
		return i18n.t('objects:list.group.noValue', { defaultValue: NO_VALUE_GROUP })
	}
	return statusPhrase(status)
}

function getBoardOrder(object: ObjectResponse) {
	const meta = object.metadata && typeof object.metadata === 'object' ? object.metadata : null
	const raw = meta ? (meta as Record<string, unknown>).board_order : null
	return typeof raw === 'number' && Number.isFinite(raw) ? raw : Number.POSITIVE_INFINITY
}

function compareDefaultCardOrder(a: ObjectResponse, b: ObjectResponse) {
	return (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id)
}

function getSortValue(object: ObjectResponse, sort: string) {
	if (sort.startsWith('metadata.')) {
		const key = sort.slice('metadata.'.length)
		const metadata = object.metadata as Record<string, unknown> | null
		return metadata?.[key] ?? null
	}

	return object[sort as keyof ObjectResponse] ?? null
}

function compareValues(aValue: unknown, bValue: unknown) {
	if (aValue == null && bValue == null) return 0
	if (aValue == null) return 1
	if (bValue == null) return -1
	if (typeof aValue === 'number' && typeof bValue === 'number') return aValue - bValue
	return String(aValue).localeCompare(String(bValue), undefined, {
		numeric: true,
		sensitivity: 'base',
	})
}

function shouldUseDisplaySort(sort?: string, order?: 'asc' | 'desc') {
	return Boolean(
		sort && order && sort !== BOARD_MANUAL_SORT && (sort !== 'createdAt' || order !== 'desc'),
	)
}

function getGroupPatch(
	object: ObjectResponse,
	groupBy: string | undefined,
	toGroupValue: string,
): PendingBoardPatch | null {
	if (!groupBy || groupBy === 'status') return { status: toGroupValue }
	if (groupBy === 'driver') return { driver: toGroupValue === NO_VALUE_GROUP ? null : toGroupValue }
	if (groupBy.startsWith('metadata.')) {
		const key = groupBy.slice('metadata.'.length)
		return {
			metadata: {
				...(object.metadata ?? {}),
				[key]: toGroupValue === NO_VALUE_GROUP ? null : toGroupValue,
			},
		}
	}
	return null
}

function getOrderedObjects(objects: ObjectResponse[], sort?: string, order?: 'asc' | 'desc') {
	if (shouldUseDisplaySort(sort, order) && sort && order) {
		return objects.slice().sort((a, b) => {
			const diff = compareValues(getSortValue(a, sort), getSortValue(b, sort))
			if (diff !== 0) return order === 'asc' ? diff : -diff
			return a.id.localeCompare(b.id)
		})
	}

	const fallbackIndexById = new Map<string, number>()
	for (const [index, object] of objects.slice().sort(compareDefaultCardOrder).entries()) {
		fallbackIndexById.set(object.id, index)
	}

	return objects.slice().sort((a, b) => {
		const aOrder = getBoardOrder(a)
		const bOrder = getBoardOrder(b)
		const aEffectiveOrder = Number.isFinite(aOrder) ? aOrder : (fallbackIndexById.get(a.id) ?? 0)
		const bEffectiveOrder = Number.isFinite(bOrder) ? bOrder : (fallbackIndexById.get(b.id) ?? 0)
		const diff = aEffectiveOrder - bEffectiveOrder
		if (diff !== 0) return diff
		return compareDefaultCardOrder(a, b)
	})
}

function getEffectiveBoardOrder(objects: ObjectResponse[], index: number) {
	const object = objects[index]
	if (!object) return null
	const order = getBoardOrder(object)
	return Number.isFinite(order) ? order : index
}

function getPointerY(event: Pick<DragEndEvent, 'activatorEvent' | 'delta'>) {
	const activatorEvent = event.activatorEvent
	const isTouchEvent = typeof TouchEvent !== 'undefined' && activatorEvent instanceof TouchEvent
	if (isTouchEvent) {
		const startY = activatorEvent.touches[0]?.clientY
		return typeof startY === 'number' ? startY + event.delta.y : null
	}

	if (activatorEvent && 'clientY' in activatorEvent) {
		const startY = activatorEvent.clientY
		return typeof startY === 'number' ? startY + event.delta.y : null
	}

	return null
}

function getDropIndex({
	active,
	over,
	targetObjects,
	draggedId,
	pointerY,
}: {
	active: DragEndEvent['active']
	over: NonNullable<DragEndEvent['over']>
	targetObjects: ObjectResponse[]
	draggedId: string
	pointerY: number | null
}) {
	const overId = String(over.id)
	const overObject = targetObjects.find((obj) => obj.id === overId)
	if (!overObject) return targetObjects.length

	const overIndex = targetObjects.findIndex((obj) => obj.id === overObject.id)
	if (overIndex < 0) return targetObjects.length

	const activeRect = active.rect.current.translated ?? active.rect.current.initial
	const overRect = over.rect
	if (!overRect) return overIndex

	const activeCenterY = activeRect ? activeRect.top + activeRect.height / 2 : null
	const dragReferenceY = pointerY ?? activeCenterY
	if (dragReferenceY === null) return overIndex
	const overMiddleY = overRect.top + overRect.height / 2
	const insertAfter = dragReferenceY > overMiddleY
	const insertIndex = overIndex + (insertAfter ? 1 : 0)

	// Guard against the dragged card being the same card that was hovered.
	if (overObject.id === draggedId) return overIndex

	return Math.min(insertIndex, targetObjects.length)
}

export function BoardView({
	objectType,
	clientFilter,
	objects,
	columns: initialColumns,
	boardParams = {},
	pageSize = 20,
	statusesByType,
	workspaceId,
	actors,
	isLoading,
	isError,
	error,
	selectedIds = [],
	onObjectSelectionChange,
	onObjectRangeSelectionChange,
	sort,
	order,
	groupBy,
	displayColumns,
	columnVisibility,
	onManualOrderChange,
	asksByObjectId,
	onAdvance,
}: BoardViewProps) {
	const { t } = useTranslation('objects')
	const bulkUpdate = useBulkUpdateObjects(workspaceId)
	const scrollContainerRef = useRef<HTMLDivElement | null>(null)
	const [activeObject, setActiveObject] = useState<ObjectResponse | null>(null)
	const [overStatus, setOverStatus] = useState<string | null>(null)
	const [dragPreview, setDragPreview] = useState<DragPreview | null>(null)
	const [pendingPatches, setPendingPatches] = useState<Record<string, PendingBoardPatch>>({})
	const [selectionAnchorByStatus, setSelectionAnchorByStatus] = useState<Record<string, string>>({})
	const resolvedInitialColumns = useMemo<BoardObjectColumn[]>(() => {
		if (initialColumns) return initialColumns
		return deriveColumns(objectType, statusesByType, objects ?? [], groupBy, actors).map(
			(column) => ({
				...column,
				total: column.objects.length,
			}),
		)
	}, [actors, groupBy, initialColumns, objectType, objects, statusesByType])
	const [loadedColumns, setLoadedColumns] = useState<BoardObjectColumn[]>(resolvedInitialColumns)

	useEffect(() => {
		setLoadedColumns(resolvedInitialColumns)
	}, [resolvedInitialColumns])

	const displayObjects = useMemo(
		() =>
			loadedColumns
				.flatMap((column) => column.objects)
				.map((object) => {
					const pending = pendingPatches[object.id]
					if (!pending) return object
					return {
						...object,
						...(pending.status ? { status: pending.status } : {}),
						...(pending.driver !== undefined ? { driver: pending.driver } : {}),
						...(pending.metadata
							? { metadata: { ...(object.metadata ?? {}), ...pending.metadata } }
							: {}),
					}
				}),
		[loadedColumns, pendingPatches],
	)
	const displayObjectsById = useMemo(
		() => new Map(displayObjects.map((object) => [object.id, object])),
		[displayObjects],
	)
	const columns = useMemo(
		() =>
			loadedColumns.map((column) => {
				const objects = column.objects
					.map((object) => displayObjectsById.get(object.id) ?? object)
					.filter((object) => (clientFilter ? clientFilter(object) : true))
				// `total` is the column's server-side count, which a client-side
				// narrowing can't see past its loaded page — report the rendered
				// count instead so the header never promises cards that aren't there.
				return clientFilter ? { ...column, objects, total: objects.length } : { ...column, objects }
			}),
		[loadedColumns, displayObjectsById, clientFilter],
	)
	const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds])

	const appendColumnObjects = useCallback((columnValue: string, nextObjects: ObjectResponse[]) => {
		setLoadedColumns((current) =>
			current.map((column) => {
				if (column.value !== columnValue) return column
				const existingIds = new Set(column.objects.map((object) => object.id))
				const merged = [
					...column.objects,
					...nextObjects.filter((object) => !existingIds.has(object.id)),
				]
				return { ...column, objects: merged }
			}),
		)
	}, [])

	const selectSingleCard = (status: string, id: string, selected: boolean) => {
		onObjectSelectionChange?.(id, selected)
		setSelectionAnchorByStatus((current) => ({ ...current, [status]: id }))
	}

	const selectCardRange = (status: string, orderedIds: string[], id: string) => {
		const anchorId = selectionAnchorByStatus[status]
		if (selectedIds.length === 0 || !anchorId || !selectedIdSet.has(anchorId)) {
			selectSingleCard(status, id, true)
			return
		}

		const anchorIndex = orderedIds.indexOf(anchorId)
		const targetIndex = orderedIds.indexOf(id)
		if (anchorIndex < 0 || targetIndex < 0) {
			selectSingleCard(status, id, true)
			return
		}

		const start = Math.min(anchorIndex, targetIndex)
		const end = Math.max(anchorIndex, targetIndex)
		onObjectRangeSelectionChange?.(orderedIds.slice(start, end + 1))
	}

	const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }))

	// Horizontal autoscroll while a card is being dragged. At the 375px
	// viewport the trailing column can start entirely off-screen inside the
	// `overflow-x-auto` board; dnd-kit's built-in autoscroll doesn't advance
	// under synthetic pointer input, and even a real touch drag past the
	// container's right edge doesn't scroll it — the pointer is over a
	// droppable child, so nothing advances the parent's `scrollLeft`. This
	// rAF loop reads the last pointer position and nudges `scrollLeft` while
	// the pointer is inside the edge hot zone; combined with dnd-kit's
	// `MeasuringStrategy.Always` (below) it lets a card reach a column that
	// starts off-screen on both touch and mouse.
	useEffect(() => {
		if (!activeObject) return
		const container = scrollContainerRef.current
		if (!container) return

		let rafId = 0
		let speed = 0

		const tick = () => {
			if (speed === 0) {
				rafId = 0
				return
			}
			container.scrollLeft += speed
			rafId = requestAnimationFrame(tick)
		}

		const updateFromPointer = (clientX: number) => {
			const rect = container.getBoundingClientRect()
			const leftDist = clientX - rect.left
			const rightDist = rect.right - clientX
			let nextSpeed = 0
			if (leftDist >= 0 && leftDist < AUTOSCROLL_EDGE_PX) {
				const depth = 1 - leftDist / AUTOSCROLL_EDGE_PX
				nextSpeed = -AUTOSCROLL_MAX_SPEED * depth * depth
			} else if (rightDist >= 0 && rightDist < AUTOSCROLL_EDGE_PX) {
				const depth = 1 - rightDist / AUTOSCROLL_EDGE_PX
				nextSpeed = AUTOSCROLL_MAX_SPEED * depth * depth
			}
			speed = nextSpeed
			if (speed !== 0 && rafId === 0) rafId = requestAnimationFrame(tick)
		}

		const onPointerMove = (event: globalThis.PointerEvent) => {
			updateFromPointer(event.clientX)
		}
		const onTouchMove = (event: globalThis.TouchEvent) => {
			const touch = event.touches[0]
			if (touch) updateFromPointer(touch.clientX)
		}

		window.addEventListener('pointermove', onPointerMove, { passive: true })
		window.addEventListener('touchmove', onTouchMove, { passive: true })

		return () => {
			window.removeEventListener('pointermove', onPointerMove)
			window.removeEventListener('touchmove', onTouchMove)
			if (rafId !== 0) cancelAnimationFrame(rafId)
			speed = 0
		}
	}, [activeObject])

	useEffect(() => {
		setPendingPatches((current) => {
			const next = { ...current }
			let changed = false

			for (const [id, pending] of Object.entries(current)) {
				const object = displayObjects.find((obj) => obj.id === id)
				if (!object) continue

				const statusMatches = pending.status === undefined || object.status === pending.status
				const ownerMatches = pending.driver === undefined || object.driver === pending.driver
				const metadataMatches = Object.entries(pending.metadata ?? {}).every(([key, value]) => {
					const metadata = object.metadata as Record<string, unknown> | null
					return metadata?.[key] === value
				})

				if (statusMatches && ownerMatches && metadataMatches) {
					delete next[id]
					changed = true
				}
			}

			return changed ? next : current
		})
	}, [displayObjects])

	// Loading → error → empty. "No statuses configured" is a workspace
	// mis-configuration claim, so it may only be made once the query has
	// actually resolved with nothing — a first paint or a failed fetch also has
	// zero columns and must not read as one.
	if (columns.length === 0) {
		if (isLoading) return <BoardSkeleton />
		if (isError) {
			return <QueryStateError title={t('list.board.loadFailed')} error={error} />
		}
		return (
			<EmptyState
				title={t('list.board.noStatuses')}
				description={t('list.board.noStatusesHint', { type: objectType })}
			/>
		)
	}

	const handleDragEnd = (event: DragEndEvent) => {
		const { active, over } = event
		setActiveObject(null)
		setOverStatus(null)
		setDragPreview(null)
		if (!over) return
		const dragged = active.data.current?.object as ObjectResponse | undefined
		const toGroupValue = (over.data.current?.groupValue ?? over.data.current?.status) as
			| string
			| undefined
		if (!dragged || !toGroupValue) return
		const overObject = columns
			.flatMap((column) => column.objects)
			.find((object) => object.id === String(over.id))
		const sameSpot = dragged.id === overObject?.id
		const groupChanged = getObjectGroupValue(dragged, groupBy) !== toGroupValue
		if (!groupChanged && sameSpot) return
		if (!groupChanged && !overObject) return

		const groupPatch = groupChanged ? getGroupPatch(dragged, groupBy, toGroupValue) : {}
		if (groupChanged && !groupPatch) return

		const targetColumn = columns.find((column) => column.value === toGroupValue)
		if (!targetColumn) return

		const targetObjects = getOrderedObjects(
			targetColumn.objects.filter((obj) => obj.id !== dragged.id),
			sort,
			order,
		)
		const pointerY = getPointerY(event)
		const insertIndex = overObject
			? getDropIndex({
					active,
					over,
					targetObjects,
					draggedId: dragged.id,
					pointerY,
				})
			: dragPreview?.groupValue === toGroupValue
				? dragPreview.insertIndex
				: targetObjects.length

		const prevOrder =
			insertIndex > 0 ? getEffectiveBoardOrder(targetObjects, insertIndex - 1) : null
		const nextOrder =
			insertIndex < targetObjects.length ? getEffectiveBoardOrder(targetObjects, insertIndex) : null

		let nextBoardOrder: number
		if (prevOrder === null && nextOrder === null) nextBoardOrder = 0
		else if (prevOrder === null) nextBoardOrder = (nextOrder ?? 1) - 1
		else if (nextOrder === null) nextBoardOrder = prevOrder + 1
		else nextBoardOrder = prevOrder + (nextOrder - prevOrder) / 2

		const nextMetadata: NonNullable<BulkUpdateObjectsInput['patch']['metadata']> = {
			...(dragged.metadata ?? {}),
			board_order: nextBoardOrder,
		}
		const pendingPatch: PendingBoardPatch = {
			...groupPatch,
			metadata: {
				...(groupPatch?.metadata ?? dragged.metadata ?? {}),
				board_order: nextBoardOrder,
			},
		}

		setPendingPatches((current) => ({
			...current,
			[dragged.id]: pendingPatch,
		}))

		const removePendingPatch = () => {
			setPendingPatches((current) => {
				const { [dragged.id]: _removed, ...rest } = current
				return rest
			})
		}

		bulkUpdate.mutate(
			{
				ids: [dragged.id],
				patch: pendingPatch,
			},
			{
				onSuccess: (data) => {
					const result = data.results.find((item) => item.id === dragged.id)
					// A missing entry is treated the same as an explicit failure: the
					// server never confirmed this id, so the optimistic patch must not
					// be left in place pretending the move landed.
					if (!result?.ok) {
						removePendingPatch()
						toast.error(result?.error ?? t('list.board.moveFailed'))
						return
					}
					// Flip to manual ordering only once the write has landed. The sort is
					// part of the board query key, so flipping it at drop time starts a
					// first-ever fetch for the new key concurrently with the bulk-update
					// POST. That fetch can read pre-commit rows, and the mutation's
					// invalidate cannot supersede a fetch that has no data yet (TanStack
					// dedupes into it), so the stale board would stick.
					if (shouldUseDisplaySort(sort, order)) onManualOrderChange?.()
				},
				onError: (err) => {
					removePendingPatch()
					toast.error(errorSentence(err, t('list.board.moveFailed')))
				},
			},
		)
	}

	return (
		<DndContext
			collisionDetection={pointerFirstCollisionDetection}
			// Re-measure droppable rects on every collision check. Without this,
			// dnd-kit caches the rects at drag start — so when the board
			// horizontally scrolls during a drag (see the autoscroll effect
			// above), a column that started off-screen still has its original
			// off-screen rect and `pointerWithin` never fires on it even when
			// the pointer is geometrically inside its new on-screen position.
			measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
			sensors={sensors}
			onDragStart={({ active }) => {
				const object = active.data.current?.object as ObjectResponse | undefined
				setActiveObject(object ?? null)
			}}
			onDragOver={(event: DragOverEvent) => {
				const { active, over } = event
				const toGroupValue = (over?.data.current?.groupValue ?? over?.data.current?.status) as
					| string
					| undefined
				setOverStatus(toGroupValue ?? null)
				const dragged = active.data.current?.object as ObjectResponse | undefined
				const groupChanged = dragged
					? getObjectGroupValue(dragged, groupBy) !== toGroupValue
					: false
				if (!dragged || !toGroupValue || !groupChanged || !over) {
					setDragPreview(null)
					return
				}

				if (!getGroupPatch(dragged, groupBy, toGroupValue)) {
					setDragPreview(null)
					return
				}

				const targetColumn = columns.find((column) => column.value === toGroupValue)
				if (!targetColumn) {
					setDragPreview(null)
					return
				}

				const targetObjects = getOrderedObjects(
					targetColumn.objects.filter((obj) => obj.id !== dragged.id),
					sort,
					order,
				)
				const overObject = targetObjects.find((object) => object.id === String(over.id))
				if (!overObject && targetObjects.length > 0) {
					setDragPreview((current) =>
						current?.groupValue === toGroupValue
							? current
							: { groupValue: toGroupValue, insertIndex: targetObjects.length },
					)
					return
				}

				const insertIndex = overObject
					? getDropIndex({
							active,
							over,
							targetObjects,
							draggedId: dragged.id,
							pointerY: getPointerY(event),
						})
					: targetObjects.length
				setDragPreview({ groupValue: toGroupValue, insertIndex })
			}}
			onDragCancel={() => {
				setActiveObject(null)
				setDragPreview(null)
			}}
			onDragEnd={handleDragEnd}
		>
			<div
				ref={scrollContainerRef}
				data-testid="board-view"
				className={cn('flex gap-3 overflow-x-auto pb-2', activeObject && 'cursor-grabbing')}
			>
				{columns.map((column, columnIndex) => (
					<BoardColumn
						key={column.id}
						status={column.value}
						label={column.label}
						objects={column.objects}
						total={column.total}
						asksByObjectId={asksByObjectId}
						onAdvance={onAdvance}
						nextStatus={columns[columnIndex + 1]?.value}
						nextLabel={columns[columnIndex + 1]?.label}
						workspaceId={workspaceId}
						actors={actors}
						isLoading={isLoading}
						isOverTarget={
							overStatus === column.value &&
							!!activeObject &&
							getObjectGroupValue(activeObject, groupBy) !== column.value
						}
						previewObject={
							dragPreview?.groupValue === column.value && activeObject
								? { ...activeObject, ...getGroupPatch(activeObject, groupBy, column.value) }
								: null
						}
						previewIndex={dragPreview?.groupValue === column.value ? dragPreview.insertIndex : null}
						selectedIds={selectedIdSet}
						onObjectSelectionChange={selectSingleCard}
						onObjectRangeSelectionChange={selectCardRange}
						sort={sort}
						order={order}
						displayColumns={displayColumns}
						columnVisibility={columnVisibility}
						loadMore={
							<ColumnLoadMore
								workspaceId={workspaceId}
								boardParams={boardParams}
								columnValue={column.value}
								loadedCount={column.objects.length}
								total={column.total}
								pageSize={pageSize}
								onLoaded={appendColumnObjects}
							/>
						}
					/>
				))}
			</div>
			<DragOverlay dropAnimation={null}>
				{activeObject ? (
					<div className="pointer-events-none cursor-grabbing rotate-2 scale-[1.02] shadow-lg">
						<BoardCard
							object={activeObject}
							workspaceId={workspaceId}
							actors={actors}
							columns={displayColumns}
							columnVisibility={columnVisibility}
						/>
					</div>
				) : null}
			</DragOverlay>
		</DndContext>
	)
}

interface BoardColumnProps {
	status: string
	label: string
	objects: ObjectResponse[]
	total: number
	workspaceId: string
	actors?: ActorListItem[]
	isLoading?: boolean
	isOverTarget?: boolean
	previewObject?: ObjectResponse | null
	previewIndex?: number | null
	selectedIds: Set<string>
	onObjectSelectionChange?: (status: string, id: string, selected: boolean) => void
	onObjectRangeSelectionChange?: (status: string, orderedIds: string[], id: string) => void
	sort?: string
	order?: 'asc' | 'desc'
	displayColumns?: DisplayPanelColumn[]
	columnVisibility?: VisibilityState
	loadMore?: ReactNode
	asksByObjectId?: Map<string, NotificationResponse>
	onAdvance?: (objectId: string, status: string) => void
	nextStatus?: string
	nextLabel?: string
}

function BoardColumn({
	status,
	label,
	objects,
	total,
	workspaceId,
	actors,
	isLoading,
	isOverTarget,
	previewObject,
	previewIndex,
	selectedIds,
	onObjectSelectionChange,
	onObjectRangeSelectionChange,
	sort,
	order,
	displayColumns,
	columnVisibility,
	loadMore,
	asksByObjectId,
	onAdvance,
	nextStatus,
	nextLabel,
}: BoardColumnProps) {
	const { t } = useTranslation('objects')
	const { setNodeRef, isOver, active } = useDroppable({
		id: `col:${status}`,
		data: { groupValue: status },
	})

	const activeObject = active?.data.current?.object as ObjectResponse | undefined
	const isValidTarget = Boolean(
		(isOverTarget ?? isOver) && activeObject && activeObject.status !== status,
	)
	const orderedObjects = getOrderedObjects(objects, sort, order)
	const needsYouCount = asksByObjectId
		? objects.filter((object) => asksByObjectId.get(object.id)?.status === 'pending').length
		: 0
	const orderedIds = useMemo(() => orderedObjects.map((object) => object.id), [orderedObjects])
	const previewCard = previewObject ? (
		<DropPreview
			object={previewObject}
			workspaceId={workspaceId}
			actors={actors}
			displayColumns={displayColumns}
			columnVisibility={columnVisibility}
		/>
	) : null

	return (
		<div
			ref={setNodeRef}
			data-testid={`board-column-${status}`}
			data-over={isValidTarget ? '' : undefined}
			className={cn(
				'relative flex min-h-[28rem] shrink-0 flex-col gap-2 rounded-xl border border-dashed border-transparent bg-muted p-2 transition-colors',
				'w-full sm:w-72 md:w-72 lg:w-80',
				isValidTarget && 'border-brand bg-brand/5',
			)}
		>
			<div className="flex items-baseline gap-2 px-1.5 pt-1 min-w-0">
				<span className="inline-block shrink-0 text-[13px] font-semibold text-foreground first-letter:uppercase">
					{humanizeStatus(label)}
				</span>
				{/* Plain count (mockup 976) — the loaded-of-total reading moved to the
				    column note slot on the right (mockup 978). */}
				<span className="shrink-0 text-[13px] font-medium tabular-nums text-muted-foreground">
					{total}
				</span>
				{needsYouCount > 0 && (
					<span
						title={t('list.board.waitingOnYou')}
						className="shrink-0 truncate rounded-[5px] bg-ask-surface px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase tracking-[0.06em] text-warning"
					>
						{t('list.board.needYou', { count: needsYouCount })}
					</span>
				)}
				{total > objects.length && (
					<span className="ml-auto min-w-0 truncate text-[10px] text-muted-foreground/60">
						{t('list.board.loadedOf', { loaded: objects.length, total })}
					</span>
				)}
			</div>

			<div
				className={cn(
					'relative flex min-h-24 flex-1 flex-col gap-2 overflow-y-auto rounded-md pr-1 transition-colors',
					'max-h-[calc(100dvh-var(--spacing)*70)]',
					isValidTarget &&
						'border border-dashed border-border/70 bg-accent/10 ring-1 ring-accent/15',
				)}
			>
				{isLoading ? (
					<div className="flex flex-col gap-2">
						{Array.from({ length: SKELETON_CARDS_PER_COLUMN }).map((_, i) => (
							<CardSkeleton
								// biome-ignore lint/suspicious/noArrayIndexKey: static skeleton rows never reorder
								key={`skeleton-${i}`}
							/>
						))}
					</div>
				) : orderedObjects.length === 0 ? (
					previewCard ? (
						previewCard
					) : isValidTarget ? (
						<div className="pointer-events-none min-h-14 rounded-md border border-dashed border-border/70 bg-accent/20 px-3 py-3 text-xs text-muted-foreground">
							{t('list.board.dropToMove', { status: humanizeStatus(status) })}
						</div>
					) : (
						<ColumnEmpty />
					)
				) : (
					<SortableContext
						items={orderedObjects.map((obj) => obj.id)}
						strategy={verticalListSortingStrategy}
					>
						<div className="flex flex-col gap-2">
							{orderedObjects.map((obj, index) => (
								<div key={obj.id} className="contents">
									{previewIndex === index && previewCard}
									<DraggableBoardCard
										object={obj}
										workspaceId={workspaceId}
										actors={actors}
										isSelected={selectedIds.has(obj.id)}
										status={status}
										orderedIds={orderedIds}
										onSelectionChange={onObjectSelectionChange}
										onRangeSelectionChange={onObjectRangeSelectionChange}
										displayColumns={displayColumns}
										columnVisibility={columnVisibility}
										ask={asksByObjectId?.get(obj.id)}
										onAdvance={nextStatus && onAdvance ? onAdvance : undefined}
										nextStatus={nextStatus}
										nextLabel={nextLabel}
									/>
								</div>
							))}
							{previewIndex === orderedObjects.length && previewCard}
							{loadMore}
						</div>
					</SortableContext>
				)}
				{isValidTarget && orderedObjects.length > 0 && previewIndex === null && (
					<div className="pointer-events-none min-h-14 rounded-md border border-dashed border-border/70 bg-accent/20 px-3 py-3 text-xs text-muted-foreground">
						{t('list.board.dropToMove', { status: humanizeStatus(status) })}
					</div>
				)}
			</div>
		</div>
	)
}

function ColumnLoadMore({
	workspaceId,
	boardParams,
	columnValue,
	loadedCount,
	total,
	pageSize,
	onLoaded,
}: {
	workspaceId: string
	boardParams: Record<string, string>
	columnValue: string
	loadedCount: number
	total: number
	pageSize: number
	onLoaded: (columnValue: string, objects: ObjectResponse[]) => void
}) {
	const { t } = useTranslation('objects')
	const sentinelRef = useRef<HTMLDivElement>(null)
	const [isFetching, setIsFetching] = useState(false)
	// Latches that stop the observer re-arming forever. `stopped` is set when a
	// request fails or when a page makes no forward progress (an empty page, or
	// only rows `appendColumnObjects` already deduped away — which leaves
	// `loadedCount` unchanged and the sentinel still intersecting). Without it
	// the effect re-runs the moment `isFetching` flips back to false and fires
	// the same request again, unbounded. Reset whenever the query identity
	// changes, so a filter change gets a fresh attempt.
	const [stopped, setStopped] = useState(false)
	// Offsets already requested for this query. A page can come back non-empty
	// yet still move nothing, when every row in it was deduped away by
	// `appendColumnObjects` — `loadedCount` stays put and we would re-request
	// the identical offset. Seeing the same offset twice means no progress.
	const attemptedOffsetsRef = useRef<Set<number>>(new Set())
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-arm only on query identity change
	useEffect(() => {
		attemptedOffsetsRef.current = new Set()
		setStopped(false)
	}, [boardParams, columnValue])
	const hasMore = loadedCount < total && !stopped

	useEffect(() => {
		if (!hasMore || isFetching || !sentinelRef.current) return
		const observer = new IntersectionObserver(
			(entries) => {
				if (!entries[0]?.isIntersecting) return
				if (attemptedOffsetsRef.current.has(loadedCount)) {
					setStopped(true)
					return
				}
				attemptedOffsetsRef.current.add(loadedCount)
				setIsFetching(true)
				api.objects
					.board(workspaceId, {
						...boardParams,
						column: columnValue,
						limit: String(pageSize),
						offset: String(loadedCount),
					})
					.then((response) => {
						const next = response.columns[0]?.objects ?? []
						// An empty page means the server has nothing further for this
						// column (or omitted it entirely) — stop rather than re-asking.
						if (next.length === 0) setStopped(true)
						onLoaded(columnValue, next)
					})
					.catch((err) => {
						setStopped(true)
						toast.error(errorSentence(err, i18n.t('objects:list.board.loadMoreFailed')))
					})
					.finally(() => setIsFetching(false))
			},
			{ rootMargin: '120px' },
		)
		observer.observe(sentinelRef.current)
		return () => observer.disconnect()
	}, [boardParams, columnValue, hasMore, isFetching, loadedCount, onLoaded, pageSize, workspaceId])

	if (!hasMore) return null

	return (
		<div ref={sentinelRef} className="py-2 text-center text-xs text-muted-foreground">
			{isFetching ? t('list.board.loadingMore') : t('list.board.scrollForMore')}
		</div>
	)
}

function DropPreview({
	object,
	workspaceId,
	actors,
	displayColumns,
	columnVisibility,
}: {
	object: ObjectResponse
	workspaceId: string
	actors?: ActorListItem[]
	displayColumns?: DisplayPanelColumn[]
	columnVisibility?: VisibilityState
}) {
	return (
		<div
			data-testid="board-drop-preview"
			aria-hidden="true"
			className="pointer-events-none opacity-40"
		>
			<BoardCard
				object={object}
				workspaceId={workspaceId}
				actors={actors}
				columns={displayColumns}
				columnVisibility={columnVisibility}
			/>
		</div>
	)
}

interface DraggableBoardCardProps {
	object: ObjectResponse
	workspaceId: string
	actors?: ActorListItem[]
	isSelected?: boolean
	status: string
	orderedIds: string[]
	onSelectionChange?: (status: string, id: string, selected: boolean) => void
	onRangeSelectionChange?: (status: string, orderedIds: string[], id: string) => void
	displayColumns?: DisplayPanelColumn[]
	columnVisibility?: VisibilityState
	ask?: NotificationResponse
	onAdvance?: (objectId: string, status: string) => void
	nextStatus?: string
	nextLabel?: string
}

function DraggableBoardCard({
	object,
	workspaceId,
	actors,
	isSelected,
	status,
	orderedIds,
	onSelectionChange,
	onRangeSelectionChange,
	displayColumns,
	columnVisibility,
	ask,
	onAdvance,
	nextStatus,
	nextLabel,
}: DraggableBoardCardProps) {
	const { t } = useTranslation('objects')
	// A viewer cannot move a card between columns, so it does not pick up.
	const canWrite = useCanWrite()
	const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
		id: object.id,
		data: { object, status: object.status },
		disabled: !canWrite,
	})
	const longPressTimerRef = useRef<number | null>(null)
	const longPressStartRef = useRef<{ x: number; y: number } | null>(null)
	const suppressNextClickRef = useRef(false)
	const suppressNextContextMenuRef = useRef(false)

	const clearLongPress = () => {
		if (longPressTimerRef.current) {
			window.clearTimeout(longPressTimerRef.current)
			longPressTimerRef.current = null
		}
		longPressStartRef.current = null
	}

	const toggleSelection = () => {
		onSelectionChange?.(status, object.id, !isSelected)
	}

	const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
		const sortablePointerDown = listeners?.onPointerDown as
			| ((event: PointerEvent<HTMLDivElement>) => void)
			| undefined
		sortablePointerDown?.(event)
		if (!onSelectionChange || (event.pointerType !== 'touch' && event.pointerType !== 'pen')) return
		longPressStartRef.current = { x: event.clientX, y: event.clientY }
		longPressTimerRef.current = window.setTimeout(() => {
			suppressNextClickRef.current = true
			suppressNextContextMenuRef.current = true
			toggleSelection()
			clearLongPress()
		}, LONG_PRESS_MS)
	}

	const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
		const start = longPressStartRef.current
		if (!start) return
		const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y)
		if (moved > LONG_PRESS_MOVE_TOLERANCE) clearLongPress()
	}

	const handleClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
		if (suppressNextClickRef.current) {
			suppressNextClickRef.current = false
			event.preventDefault()
			event.stopPropagation()
			return
		}
		if (event.shiftKey && onRangeSelectionChange) {
			event.preventDefault()
			event.stopPropagation()
			onRangeSelectionChange(status, orderedIds, object.id)
		}
	}

	return (
		<div
			ref={setNodeRef}
			{...attributes}
			{...listeners}
			data-testid="board-card-draggable"
			data-state={isSelected ? 'selected' : undefined}
			// The card body is a `<Link>` (`<a>`), and anchors are `draggable`
			// by default — so pressing on the card fires the browser's native
			// HTML5 dragstart alongside dnd-kit's PointerSensor. That paints a
			// second ghost image, and if the native drag ends off-viewport
			// dnd-kit never sees the pointer-up, leaving the DragOverlay
			// stranded ("orphaned drag overlay" in the DoD). Cancelling the
			// native dragstart here leaves dnd-kit's pointer-based drag
			// untouched.
			onDragStart={(event) => event.preventDefault()}
			onContextMenu={(event) => {
				event.preventDefault()
				if (suppressNextContextMenuRef.current) {
					suppressNextContextMenuRef.current = false
					event.stopPropagation()
					return
				}
				if (!onSelectionChange) return
				toggleSelection()
			}}
			onPointerDown={handlePointerDown}
			onPointerMove={handlePointerMove}
			onPointerUp={clearLongPress}
			onPointerCancel={clearLongPress}
			onPointerLeave={clearLongPress}
			onClickCapture={handleClickCapture}
			className={cn(
				'touch-none select-none cursor-grab active:cursor-grabbing',
				isDragging && 'cursor-grabbing opacity-40',
			)}
			style={{
				transform: transform
					? `translate3d(${transform.x}px, ${transform.y}px, 0) scaleX(${transform.scaleX ?? 1}) scaleY(${transform.scaleY ?? 1})`
					: undefined,
				transition,
			}}
		>
			<BoardCard
				object={object}
				workspaceId={workspaceId}
				actors={actors}
				isSelected={isSelected}
				columns={displayColumns}
				columnVisibility={columnVisibility}
				ask={ask}
				onAdvance={onAdvance && nextStatus ? () => onAdvance(object.id, nextStatus) : undefined}
				advanceLabel={
					nextLabel ? t('list.board.moveTo', { status: humanizeStatus(nextLabel) }) : undefined
				}
			/>
		</div>
	)
}

// First-paint placeholder for the whole board — the column shells the real
// board renders, before any column data exists to render them from.
function BoardSkeleton() {
	return (
		<div className="flex gap-3 overflow-x-auto pb-2">
			{Array.from({ length: 3 }).map((_, columnIndex) => (
				<div
					// biome-ignore lint/suspicious/noArrayIndexKey: static skeleton columns never reorder
					key={`board-skeleton-${columnIndex}`}
					className="flex w-[280px] shrink-0 flex-col gap-2"
				>
					{Array.from({ length: SKELETON_CARDS_PER_COLUMN }).map((_, cardIndex) => (
						<CardSkeleton
							// biome-ignore lint/suspicious/noArrayIndexKey: static skeleton rows never reorder
							key={`board-skeleton-${columnIndex}-${cardIndex}`}
						/>
					))}
				</div>
			))}
		</div>
	)
}

function CardSkeleton() {
	return (
		<div
			data-testid="board-card-skeleton"
			className="h-16 animate-pulse rounded-xl border border-border bg-card"
		/>
	)
}

// Mockup 988: an empty column is just the drop target, nothing more.
function ColumnEmpty() {
	const { t } = useTranslation('objects')
	return (
		<div className="rounded-xl border border-dashed border-border px-3 py-4 text-center text-[10.5px] text-muted-foreground">
			{t('list.board.dropHere')}
		</div>
	)
}
