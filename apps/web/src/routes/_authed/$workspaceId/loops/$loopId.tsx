import { ActivityItem } from '@/components/activity/activity-item'
import { PageHeader } from '@/components/layout/page-header'
import { AskBanner } from '@/components/loops/ask-banner'
import { ForkDialog } from '@/components/loops/fork-dialog'
import { InstalledFlowStatus } from '@/components/loops/installed-flow-controls'
import { LoopBlockError } from '@/components/loops/loop-block-error'
import { LoopBriefingTab } from '@/components/loops/loop-briefing-tab'
import { itemsNeedingYou } from '@/components/loops/loop-counters'
import { LoopDecisions } from '@/components/loops/loop-decisions'
import { LoopDetailTabs } from '@/components/loops/loop-detail-tabs'
import { LoopFirstRunBanner } from '@/components/loops/loop-first-run-banner'
import { LoopFlow } from '@/components/loops/loop-flow'
import { LOOP_PILL_STYLES, isLiveLoopPill, loopPillStyle } from '@/components/loops/loop-pill'
import {
	LoopProposedEdit,
	type PlanDiffRow,
	diffLoopPlans,
	readStoredPlan,
} from '@/components/loops/loop-proposed-edit'
import { LoopStats } from '@/components/loops/loop-stats'
import { LoopTags } from '@/components/loops/loop-tags'
import { LoopUtteranceInput } from '@/components/loops/loop-utterance-input'
import { LoopViewTab } from '@/components/loops/loop-view-tab'
import { ReceiptRoutesPanel } from '@/components/loops/receipt-routes-panel'
import { TargetsAndOwners } from '@/components/loops/targets-and-owners'
import { UninstallDialog } from '@/components/loops/uninstall-dialog'
import { ListView } from '@/components/objects/list/list-view'
import { ObjectDetailBody } from '@/components/objects/object-detail-body'
import { ObjectLockControls } from '@/components/objects/object-lock-controls'
import { TimelineTab } from '@/components/objects/timeline-tab'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { EditableTitle } from '@/components/shared/editable-title'
import { EmptyState } from '@/components/shared/empty-state'
import { Skeleton } from '@/components/shared/loading-skeleton'
import { QueryStateError } from '@/components/shared/query-state'
import { RouteError } from '@/components/shared/route-error'
import { StatusBadge } from '@/components/shared/status-badge'
import { TypeBadge } from '@/components/shared/type-badge'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useActors } from '@/hooks/use-actors'
import { useLoopBriefingPages } from '@/hooks/use-briefings'
import { useCanWrite } from '@/hooks/use-can-write'
import { useCreateViewWithAgent } from '@/hooks/use-create-view-with-agent'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useInstalledLoops } from '@/hooks/use-installed-loops'
import { useLoadFailed } from '@/hooks/use-load-failed'
import {
	useLoop,
	useLoopActivity,
	useLoopFileIds,
	useLoopMembersAmong,
	useLoopMembership,
	useLoops,
	useObjectsByIds,
} from '@/hooks/use-loops'
import { useNotifications } from '@/hooks/use-notifications'
import { useDeleteObject, useObject, useUpdateObject } from '@/hooks/use-objects'
import { useCreateTrigger, useTriggerSummaries } from '@/hooks/use-triggers'
import {
	type PeriodPickerLocation,
	trackAskBannerDecideClicked,
	trackLoopResultOpened,
	trackLoopViewed,
	trackPeriodPickerChanged,
} from '@/lib/analytics'
import { api } from '@/lib/api'
import type { LoopSummary } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import { CREATE_VIEW_LABEL } from '@/lib/create-view-message'
import { errorSentence } from '@/lib/error-sentence'
import {
	type FlowPeriod,
	type PeriodSearch,
	periodFromSearch,
	periodToSearch,
	validatePeriodSearch,
} from '@/lib/flow-period'
import { nextFireAt, nextFireLabel } from '@/lib/loop-next-fire'
import { type LoopPlan, parseLoopDescription } from '@/lib/loop-plan'
import { queryKeys } from '@/lib/query-keys'
import { useWorkspace } from '@/lib/workspace-context'
import {
	type LoopStatus,
	applyLoopView,
	readLoopViews,
	toLoopViewsMetadata,
	useWaitingOnViewer,
} from '@maskin/shared'
import { useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import type { GroupingState, RowSelectionState, VisibilityState } from '@tanstack/react-table'
import {
	Check,
	ChevronDown,
	GitFork,
	LayoutDashboard,
	MoreHorizontal,
	Pause,
	Play,
	Trash2,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

/** Relationship type marking loop membership — mirrors
 * `LOOP_MEMBERSHIP_RELATIONSHIP_TYPE` in `apps/dev/src/routes/loops.ts`.
 * Source is the loop, target is the child object. */
const LOOP_MEMBERSHIP_RELATIONSHIP_TYPE = 'in_loop'

const NO_IDS: readonly string[] = []

const ITEMS_GROUPING: GroupingState = ['status']
const ITEMS_COLUMNS: VisibilityState = {}

export const Route = createFileRoute('/_authed/$workspaceId/loops/$loopId')({
	component: LoopDetailRoute,
	// The period the page counts its numbers for rides in the address (?period=last_week), so a copied
	// link opens the same window. Anything unknown is dropped and the page opens on Last 7 days.
	validateSearch: (search: Record<string, unknown>): PeriodSearch => validatePeriodSearch(search),
	errorComponent: ({ error, reset }) => <RouteError error={error} reset={reset} />,
})

interface ProposedEdit {
	/** What the operator just said — the clause, shown on the card. */
	utterance: string
	rows: PlanDiffRow[]
	nextPlan: LoopPlan
	/** The full sentence `nextPlan` was parsed from (source + clause), persisted
	 *  alongside the plan so the next refinement builds on it. */
	nextSource: string
}

const LOOP_STAGES = ['pilot', 'supervised', 'live'] as const satisfies readonly LoopStatus[]

function SetupBlock({
	label,
	text,
	children,
}: { label: string; text?: string | null; children?: ReactNode }) {
	const { t } = useTranslation('agents')
	return (
		<section className="flex flex-col gap-2">
			<span className="font-mono text-[10px] font-bold uppercase tracking-[0.11em] text-muted-foreground">
				{label}
			</span>
			{children ?? (
				<p className="text-[14px] leading-[1.55] text-foreground">
					{text?.trim() ? text : t('flowView.page.notSet')}
				</p>
			)}
		</section>
	)
}

function LoopDetailRoute() {
	const { t } = useTranslation('agents')
	const { loopId } = Route.useParams()
	const search = Route.useSearch()
	const navigatePeriod = Route.useNavigate()
	const period = useMemo(() => periodFromSearch(search), [search])
	const { workspaceId, workspace } = useWorkspace()
	const canWrite = useCanWrite()
	const createView = useCreateViewWithAgent()
	const {
		data: loopData,
		isLoading: loopLoading,
		isError: isLoopError,
		isPlaceholderData: loopPeriodLoading,
		error: loopError,
		refetch: refetchLoop,
	} = useLoop(loopId, workspaceId, period)
	// A period that fails to load keeps the last good flow on screen: the Targets block says so
	// and offers Try again, and the picker stays usable. Only a first load with nothing to show
	// turns the whole page into the error.
	const lastGoodLoop = useRef<{ id: string; loop: NonNullable<typeof loopData> } | null>(null)
	if (loopData) lastGoodLoop.current = { id: loopId, loop: loopData }
	const loop =
		loopData ??
		(isLoopError && lastGoodLoop.current?.id === loopId ? lastGoodLoop.current.loop : undefined)
	const objectQuery = useObject(loopId)
	const { data: object } = objectQuery
	useDocumentTitle(loop?.name)
	// One event per open of a loop page. Keyed on the id so refetches and
	// StrictMode's double effect do not repeat it.
	const viewedLoopRef = useRef<string | null>(null)
	const viewedLoopId = loop?.id ?? null
	useEffect(() => {
		if (!viewedLoopId || viewedLoopRef.current === viewedLoopId) return
		viewedLoopRef.current = viewedLoopId
		trackLoopViewed({ entity_id: viewedLoopId })
	}, [viewedLoopId])
	// One window per flow page, shared by the Overview and every results tab. A change is one event
	// (a custom range counts once, on Apply); opening a link with a period in it sends nothing.
	const handlePeriodChange = useCallback(
		(next: FlowPeriod, location: PeriodPickerLocation) => {
			void navigatePeriod({ search: periodToSearch(next), replace: false })
			trackPeriodPickerChanged({ flow_id: loopId, period: next.id, location })
		},
		[navigatePeriod, loopId],
	)
	const triggersQuery = useTriggerSummaries(workspaceId)
	const { data: triggers } = triggersQuery
	const actorsQuery = useActors(workspaceId)
	const { data: actors } = actorsQuery
	const [tab, setTab] = useState('overview')
	// The whole item list is read only for the Items tab: a flow can hold thousands, and the
	// rest of the page needs its counts (from the flow) and a few items (below).
	const edgesQuery = useLoopMembership(workspaceId, loopId, { enabled: tab === 'items' })
	const { data: membership } = edgesQuery
	const childIds = membership?.itemIds ?? NO_IDS
	const childrenQuery = useObjectsByIds(workspaceId, childIds)
	const { data: children } = childrenQuery
	const { data: attachedFileIds } = useLoopFileIds(workspaceId, loopId)
	const activityQuery = useLoopActivity(loopId, workspaceId)
	const { data: activityEvents } = activityQuery
	const { data: needsInputNotifications } = useNotifications(workspaceId, { type: 'needs_input' })
	// The items waiting on the viewer: only those with a pending ask, and only if in this flow.
	const viewerId = getStoredActor()?.id
	const askedItemIds = useMemo(
		() =>
			(needsInputNotifications ?? []).flatMap((n) =>
				n.status === 'pending' && n.objectId && n.targetActorId === viewerId ? [n.objectId] : [],
			),
		[needsInputNotifications, viewerId],
	)
	const { data: askedMemberIds } = useLoopMembersAmong(workspaceId, loopId, askedItemIds)
	const { data: askedItems } = useObjectsByIds(workspaceId, askedMemberIds ?? NO_IDS)
	// A block whose calls fail, or stay unanswered for 30 s, says so with a retry instead of
	// rendering empty. Each block judges only its own calls, so one slow call does not blank
	// the others. Called before the early returns so hook order stays stable.
	const loopFailed = useLoadFailed({ data: loop, isLoading: loopLoading, isError: isLoopError })
	const objectFailed = useLoadFailed(objectQuery)
	const triggersFailed = useLoadFailed(triggersQuery)
	const actorsFailed = useLoadFailed(actorsQuery)
	const edgesFailed = useLoadFailed(edgesQuery)
	const childrenFailed = useLoadFailed(childrenQuery)
	const activityFailed = useLoadFailed(activityQuery)
	// How the flow runs needs only its triggers and agents.
	const flowFailed = triggersFailed || actorsFailed
	const queryClient = useQueryClient()
	const updateObject = useUpdateObject(workspaceId)
	const deleteObject = useDeleteObject(workspaceId)
	const navigate = useNavigate()
	// The install row of a marketplace flow, found by the flow object it created.
	const { data: installsData } = useInstalledLoops(workspaceId)
	const install = installsData?.installs.find((row) => row.objectId === loopId)
	const [forkOpen, setForkOpen] = useState(false)
	const [uninstallOpen, setUninstallOpen] = useState(false)

	const composerRef = useRef<HTMLDivElement>(null)
	const [proposedEdit, setProposedEdit] = useState<ProposedEdit | null>(null)
	const [confirmDelete, setConfirmDelete] = useState(false)
	const [itemSelection, setItemSelection] = useState<RowSelectionState>({})
	const [itemGroupsOpen, setItemGroupsOpen] = useState<Record<string, boolean>>({})

	// Custom views: an agent pins HTML files with set_loop_view
	// (metadata.views). Each is its own tab, ahead of the built-in tabs. A tab
	// that is no longer there falls back to Overview.
	const views = useMemo(() => readLoopViews(object?.metadata), [object?.metadata])
	const allViewTabs = useMemo(
		() => views.map((view, i) => ({ ...view, value: `view-${i}` })),
		[views],
	)
	// The flow has one briefing tab. It holds every briefing page attached to the flow and any
	// pinned view that is a briefing, latest first, so a pinned "Briefing" view is not a second tab.
	const briefingFileIds = useMemo(
		() => [...(attachedFileIds ?? NO_IDS), ...views.map((view) => view.fileId)],
		[attachedFileIds, views],
	)
	const briefingPages = useLoopBriefingPages(workspaceId, briefingFileIds)
	const briefingPageIds = useMemo(() => new Set(briefingPages.map((b) => b.id)), [briefingPages])
	const pinnedBriefing = allViewTabs.find((v) => briefingPageIds.has(v.fileId))
	const viewTabs = useMemo(
		() => allViewTabs.filter((v) => !briefingPageIds.has(v.fileId)),
		[allViewTabs, briefingPageIds],
	)
	const activeView = viewTabs.find((v) => v.value === tab)
	const hasBriefings = briefingPages.length > 0
	const activeTab =
		tab === 'overview' ||
		['items', 'activity', 'setup'].includes(tab) ||
		activeView ||
		(tab === 'briefings' && hasBriefings)
			? tab
			: 'overview'

	// One event per visit when a person first opens something the flow produced: the briefing tab
	// or a pinned view. Keyed on the flow id, so switching tabs back and forth does not repeat it.
	const resultKind = activeTab === 'briefings' ? 'briefing' : activeView ? 'view' : null
	const resultOpenedRef = useRef<string | null>(null)
	useEffect(() => {
		if (!viewedLoopId || !resultKind || resultOpenedRef.current === viewedLoopId) return
		resultOpenedRef.current = viewedLoopId
		trackLoopResultOpened({ entity_id: viewedLoopId, result_kind: resultKind })
	}, [viewedLoopId, resultKind])

	// D3 AskBanner wiring — the shared `useWaitingOnViewer` (T1) takes a getter
	// so `packages/shared` stays React-free. The loop-level `waitingOnViewer` bit
	// is passed as a single synthetic step. Every hook the banner needs is
	// called unconditionally BEFORE the loading / error / not-found early-returns
	// so hook order is stable across renders (React rules-of-hooks).
	const loopWaiting = loop?.waitingOnViewer === true
	const getLoopStepsForBanner = useCallback(
		() => (loopWaiting ? [{ waitingOnViewer: true }] : []),
		[loopWaiting],
	)
	const anyStepPending = useWaitingOnViewer(loop?.id ?? '', getLoopStepsForBanner)
	const firstAgentIdForBanner = loop?.agentIds[0] ?? null
	const firstAgentActor = useMemo(
		() => (firstAgentIdForBanner ? actors?.find((a) => a.id === firstAgentIdForBanner) : undefined),
		[actors, firstAgentIdForBanner],
	)
	const loopIdForBanner = loop?.id ?? ''
	const askBannerVisible = !!loop && anyStepPending
	// Real count, not a 0/1 flag — this is the dimension the bet's Won
	// condition is measured on, so a constant 1 would make every session look
	// identical in PostHog. Uses the loop-level waitingCount.
	const pendingCount = askBannerVisible ? (loop?.waitingCount ?? 0) : 0
	const handleDecideClick = useCallback(() => {
		const targetEl = document.getElementById('loop-decisions')
		// The banner can show before the Decisions card has rows; fall back to the composer.
		const target = targetEl ?? composerRef.current
		target?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
		trackAskBannerDecideClicked({ loopId: loopIdForBanner, pendingCount })
	}, [loopIdForBanner, pendingCount])

	// Same shape as `ObjectDetailShell`'s handlers: toast, then rethrow so the
	// field reopens with the reader's draft instead of silently reverting.
	const handleUpdateTitle = useCallback(
		async (title: string) => {
			try {
				await updateObject.mutateAsync({ id: loopId, data: { title } })
			} catch (err) {
				toast.error(t('flowView.page.saveFailed'))
				throw err
			}
		},
		[loopId, updateObject, t],
	)

	const createTrigger = useCreateTrigger(workspaceId)
	const loopTriggerIds = loop?.triggerIds
	const loopAgentIds = loop?.agentIds
	const driverId = object?.driver ?? undefined
	const addingTriggerRef = useRef(false)
	const [addingTrigger, setAddingTrigger] = useState(false)
	// A new trigger starts paused with placeholder settings, tied to this flow, and opens on
	// its own page to be filled in — the same start the create picker gives a trigger.
	const handleAddTrigger = useCallback(async () => {
		if (addingTriggerRef.current) return
		const actorId = getStoredActor()?.id
		if (!actorId) {
			toast.error(t('flowView.page.signInToAddTrigger'))
			return
		}
		addingTriggerRef.current = true
		setAddingTrigger(true)
		let createdId: string | null = null
		try {
			const created = await createTrigger.mutateAsync({
				name: 'New trigger',
				type: 'cron',
				config: { expression: '0 0 * * *' },
				action_prompt: 'New trigger',
				// The flow's own first agent when it has one, so the new step lands in a column
				// that exists; the person adding it otherwise, as the create picker does.
				target_actor_id: loopAgentIds?.[0] ?? actorId,
				enabled: false,
			})
			createdId = created.id
			await updateObject.mutateAsync({
				id: loopId,
				data: { metadata: { trigger_ids: [...(loopTriggerIds ?? []), created.id] } },
			})
			navigate({
				to: '/$workspaceId/triggers/$triggerId',
				params: { workspaceId, triggerId: created.id },
			})
		} catch {
			// A trigger that never got tied to the flow would sit loose in the workspace.
			if (createdId) api.triggers.delete(createdId, workspaceId).catch(() => {})
			toast.error(t('flowView.page.addTriggerFailed'))
		} finally {
			addingTriggerRef.current = false
			setAddingTrigger(false)
		}
	}, [createTrigger, updateObject, loopId, loopTriggerIds, loopAgentIds, navigate, workspaceId, t])

	// Renaming or removing a view rewrites the flow's `metadata.views`, leaving the file itself
	// alone. The list is re-read first: an agent may have pinned a view since the page loaded,
	// and the server replaces the array wholesale.
	const saveViews = useCallback(
		async (
			change: (current: typeof views) => typeof views | null,
			failure: string,
		): Promise<typeof views | null> => {
			try {
				const fresh = await objectQuery.refetch?.()
				const current = readLoopViews(fresh?.data?.metadata ?? object?.metadata)
				const next = change(current)
				if (!next) return null
				await updateObject.mutateAsync({
					id: loopId,
					// The API takes `{ name, file_id }` rows here; the client's metadata type is narrower.
					data: { metadata: { views: toLoopViewsMetadata(next) as never } },
				})
				return current
			} catch {
				toast.error(failure)
				return null
			}
		},
		[loopId, updateObject, objectQuery, object?.metadata],
	)
	// Resolves true once saved, so the rename field stays open (with the typed name) otherwise.
	const handleRenameView = useCallback(
		async (fileId: string, name: string) => {
			const saved = await saveViews((current) => {
				if (
					current.some((v) => v.fileId !== fileId && v.name.toLowerCase() === name.toLowerCase())
				) {
					toast.error(t('flowView.page.viewNameTaken'))
					return null
				}
				return current.map((v) => (v.fileId === fileId ? { ...v, name } : v))
			}, t('flowView.page.renameViewFailed'))
			return saved !== null
		},
		[saveViews, t],
	)
	const handleRemoveView = useCallback(
		async (fileId: string) => {
			const previous = await saveViews(
				(current) => current.filter((v) => v.fileId !== fileId),
				t('flowView.page.removeViewFailed'),
			)
			if (!previous) return
			setTab('overview')
			toast.success(t('flowView.page.viewRemoved'), {
				duration: 15_000,
				action: {
					label: t('flowView.page.undo'),
					onClick: () =>
						updateObject.mutate(
							{ id: loopId, data: { metadata: { views: toLoopViewsMetadata(previous) as never } } },
							{
								onError: (err) =>
									toast.error(errorSentence(err, t('flowView.page.restoreViewFailed'))),
							},
						),
				},
			})
		},
		[saveViews, updateObject, loopId, t],
	)

	// The first agent among the flow's driver and agents: only an agent can build a view.
	const viewBuilder = useMemo(() => {
		const candidates = [driverId, ...(loopAgentIds ?? [])]
		for (const id of candidates) {
			const actor = id ? actors?.find((a) => a.id === id) : undefined
			if (actor?.type === 'agent') return actor
		}
		return undefined
	}, [driverId, loopAgentIds, actors])

	// "+" next to the views: ask the flow's driver for a new one, in a chat about this flow.
	const handleNewView = useCallback(() => {
		if (!viewBuilder) return
		navigate({
			to: '/$workspaceId/chats/new',
			params: { workspaceId },
			search: {
				agentId: viewBuilder.id,
				agentName: viewBuilder.name,
				objectId: loopId,
				objectTitle: loop?.name ?? undefined,
				objectType: 'loop',
				text: `${t('flowView.page.newViewFor', { name: loop?.name ?? t('flowView.page.thisFlow') })} `,
			},
		})
	}, [viewBuilder, navigate, workspaceId, loopId, loop?.name, t])

	// "Message" on the Decisions card: bring the flow's own composer into reach and focus it.
	const handleMessageDriver = useCallback(() => {
		composerRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
		const field = composerRef.current?.querySelector<HTMLElement>(
			'textarea, [contenteditable="true"], input',
		)
		field?.focus()
	}, [])

	// The stage the flow works in. Pausing stays under the "..." menu, so a stage never hides it.
	const handleChangeStage = useCallback(
		async (status: LoopStatus) => {
			try {
				await updateObject.mutateAsync({ id: loopId, data: { status } })
			} catch {
				toast.error(t('flowView.page.stageFailed'))
			}
		},
		[loopId, updateObject, t],
	)

	// Tags other flows already use, A to Z, so a new tag can be picked instead of retyped.
	const allLoops = useLoops(workspaceId)
	const tagSuggestions = useMemo(() => {
		const seen = new Map<string, string>()
		for (const l of allLoops.data ?? [])
			for (const t of l.tags) if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t)
		return [...seen.values()].sort((a, b) =>
			a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }),
		)
	}, [allLoops.data])

	const handleUpdateTags = useCallback(
		async (tags: string[]) => {
			// Show the tag at once: the page reads it from the flow's own query and the
			// flows list, which only refresh after the save and the reload that follows it.
			const listKey = queryKeys.loops.all(workspaceId)
			const detailKey = queryKeys.loops.detail(workspaceId, loopId)
			await queryClient.cancelQueries({ queryKey: listKey })
			const previousList = queryClient.getQueryData<{ loops: LoopSummary[] }>(listKey)
			const previousDetails = queryClient.getQueriesData<{ loops: LoopSummary[] }>({
				queryKey: detailKey,
			})
			const withTags = (data: { loops: LoopSummary[] }) => ({
				...data,
				loops: data.loops.map((l) => (l.id === loopId ? { ...l, tags } : l)),
			})
			if (previousList) queryClient.setQueryData(listKey, withTags(previousList))
			queryClient.setQueriesData<{ loops: LoopSummary[] }>({ queryKey: detailKey }, (data) =>
				data ? withTags(data) : data,
			)
			try {
				await updateObject.mutateAsync({ id: loopId, data: { metadata: { tags } } })
			} catch {
				if (previousList) queryClient.setQueryData(listKey, previousList)
				for (const [key, data] of previousDetails) queryClient.setQueryData(key, data)
				toast.error(t('flowView.page.saveFailed'))
			}
		},
		[loopId, updateObject, queryClient, workspaceId, t],
	)

	const handleUpdateContent = useCallback(
		async (content: string) => {
			try {
				await updateObject.mutateAsync({ id: loopId, data: { content } })
			} catch (err) {
				toast.error(t('flowView.page.saveFailed'))
				throw err
			}
		},
		[loopId, updateObject, t],
	)

	// A loop IS an object, so deletion routes through the shared
	// `DELETE /api/objects/:id` — `useDeleteObject` already toasts, tracks and
	// invalidates the objects/bets caches; on success the viewer lands back on
	// `/loops` since the current route's data has just been removed. Mirrors the
	// agent-detail trash affordance restored in PR #1667.
	const handleDelete = useCallback(() => {
		if (!canWrite) return
		deleteObject.mutate(loopId, {
			onSuccess: () => {
				navigate({ to: '/$workspaceId/loops', params: { workspaceId } })
			},
		})
	}, [deleteObject, loopId, navigate, workspaceId, canWrite])

	// An utterance is read back as a diff against the plan snapshot `/loops/new`
	// wrote to `metadata.plan`. Loops without one (marketplace installs, MCP
	// creations) return false and fall through to the chat hand-off.
	const storedPlan = readStoredPlan(object?.metadata)
	// The sentence the stored plan was parsed from, written alongside it by
	// `/loops/new`.
	const planSource =
		typeof object?.metadata?.plan_source === 'string' ? object.metadata.plan_source : null
	const statusChains = (workspace.settings as { statuses?: Record<string, string[]> } | undefined)
		?.statuses
	const handleUtterance = useCallback(
		(utterance: string) => {
			if (!storedPlan) return false
			// A refinement is a clause, not a restatement — "Ask me before anything
			// ships" parsed on its own describes a different loop entirely (it names
			// no object type, so the parser falls back to Task). Append it to the
			// source sentence and re-read the whole thing, the same way the builder's
			// own refine chips extend the utterance rather than replacing it.
			const nextSource = planSource
				? `${planSource.trim().replace(/[.!?]+$/, '')} ${utterance.trim()}`
				: utterance
			const nextPlan = parseLoopDescription(nextSource, { statusChains })
			const rows = diffLoopPlans(storedPlan, nextPlan)
			if (rows.length === 0) return false
			setProposedEdit({ utterance, rows, nextPlan, nextSource })
			return true
		},
		[storedPlan, statusChains, planSource],
	)

	const applyProposedEdit = useCallback(() => {
		if (!proposedEdit || !canWrite) return
		updateObject.mutate(
			{
				id: loopId,
				data: {
					metadata: {
						plan: JSON.stringify(proposedEdit.nextPlan),
						// Keep the source in step with the plan, so the next refinement
						// builds on this one rather than on the original sentence.
						plan_source: proposedEdit.nextSource,
					},
				},
			},
			{
				onSuccess: () => {
					setProposedEdit(null)
					// Undo re-applies the values the edit replaced. 30 s is long enough
					// to notice a wrong read-back, short enough that it never silently
					// reverts later changes.
					const previous = object?.metadata
					toast.success(t('flowView.page.flowUpdated'), {
						duration: 30_000,
						action: previous
							? {
									label: t('flowView.page.undo'),
									onClick: () =>
										updateObject.mutate(
											{
												id: loopId,
												data: {
													metadata: {
														plan: typeof previous.plan === 'string' ? previous.plan : '',
														plan_source:
															typeof previous.plan_source === 'string' ? previous.plan_source : '',
													},
												},
											},
											{
												onSuccess: () => toast.success(t('flowView.page.changeUndone')),
												onError: (err) =>
													toast.error(errorSentence(err, t('flowView.page.undoFailed'))),
											},
										),
								}
							: undefined,
					})
				},
				onError: (err) => toast.error(errorSentence(err, t('flowView.page.applyFailed'))),
			},
		)
	}, [proposedEdit, updateObject, loopId, canWrite, object?.metadata, t])

	if (loopFailed) {
		return (
			<div className="max-w-3xl mx-auto">
				<QueryStateError
					title={t('flowView.page.loadFailed')}
					error={loopError ?? new Error(t('flowView.page.slowLoad'))}
					onRetry={() => refetchLoop()}
				/>
			</div>
		)
	}

	if (loopLoading && !loop) {
		return (
			<div className="max-w-3xl mx-auto space-y-4">
				<Skeleton className="h-8 w-64" />
				<Skeleton className="h-4 w-full max-w-96" />
				<Skeleton className="h-20 w-full" />
				<Skeleton className="h-32 w-full" />
			</div>
		)
	}

	if (!loop) {
		return (
			<div className="max-w-3xl mx-auto">
				<EmptyState
					title={t('flowView.page.notFound')}
					description={t('flowView.page.notFoundHint')}
				/>
			</div>
		)
	}

	const loopTriggers = (triggers ?? []).filter((t) => loop.triggerIds.includes(t.id))
	// D3 AskBanner content sourcing: the banner names the loop's first agent.
	const askAgentActor = firstAgentActor ?? null
	const askAgentName = askAgentActor?.name ?? t('flowView.page.thisFlowCapital')
	// Copy pattern per SPEC: `{agentName} asks — {askText}`.
	const askText = t('flowView.page.askText')
	const askAvatarType = firstAgentActor?.type
	const decideJumpHref = '#loop-decisions'

	const installedFromMarketplaceLoopId = object?.metadata?.installed_from_marketplace_loop_id
	const isInstalledFromMarketplace = typeof installedFromMarketplaceLoopId === 'string'

	// Best-effort derivations against the current LoopSummary shape, feeding
	// LoopStats' v4 5-tile branch:
	// - cyclesRunning: `inProgressCount` while the loop is on the live rungs of
	//   the pill ladder (pilot / supervised / live), else 0 —
	//   matches the SPEC's "count of open cycles where pill.stateSlug === live".
	// - asksWaiting: `waitingCount` from the loop payload — the count of
	//   sessions on this loop's triggers currently in `waiting_for_input`.
	//   Same predicate the D3 AskBanner uses, so the tile and the banner never
	//   disagree (`ask_banner_decide_clicked.pendingCount` and this tile are
	//   the same number).
	// - nextFire: earliest enabled cron/reminder trigger's next firing time,
	//   formatted `in Nm`/`in Nh`/`in Nd`/an absolute date past a week out.
	const cyclesRunning = isLiveLoopPill(loop.pill) ? loop.inProgressCount : 0
	const asksWaiting = loop.waitingCount
	const nextFire = nextFireLabel(nextFireAt(loopTriggers))
	const pill = loopPillStyle(loop.pill)
	// The flow's driver is the object's own `driver`; no driver, no pill.
	const driver = object?.driver ? actors?.find((a) => a.id === object.driver) : undefined
	const needsYouRows = itemsNeedingYou(askedItems ?? [], needsInputNotifications ?? [], viewerId)
	// Groups follow the workspace's status order; inside a group, A to Z by title.
	const statusRank = new Map<string, number>()
	for (const chain of Object.values(statusChains ?? {})) {
		for (const status of chain) if (!statusRank.has(status)) statusRank.set(status, statusRank.size)
	}
	const sortedChildren = [...(children ?? [])].sort(
		(a, b) =>
			(statusRank.get(a.status) ?? Number.MAX_SAFE_INTEGER) -
				(statusRank.get(b.status) ?? Number.MAX_SAFE_INTEGER) ||
			(a.title ?? '').localeCompare(b.title ?? '', undefined, {
				sensitivity: 'base',
				numeric: true,
			}),
	)
	const isPaused = loop.status === 'paused'
	// Built but never run: no children have entered it and nothing has happened.
	// Unknown is not empty: when the membership or activity call failed, say nothing.
	const itemCount = loop.inProgressCount + loop.closedCount
	const isPreFirstRun = itemCount === 0 && (activityEvents?.length ?? 0) === 0 && !activityFailed

	// Resuming returns the loop to `pilot`, the lowest live rung of the
	// autonomy ladder, matching every server-side creation path
	// (installed-loops.ts, workspace-bootstrap.ts): a loop that has been paused
	// re-earns trust rather than snapping back to full autonomy. The trigger
	// re-enable is handled server-side by the status hook in
	// PATCH /api/objects/:id, so this only writes the status.
	const togglePause = () => {
		if (!canWrite) return
		updateObject.mutate({
			id: loop.id,
			data: { status: isPaused ? 'pilot' : 'paused' },
		})
	}

	return (
		<>
			<PageHeader
				title={loop.name ?? t('flowView.page.untitled')}
				actions={
					confirmDelete ? (
						// Inline confirm mirrors the agent-detail delete affordance
						// (PR #1667) — a Radix Dialog would collide with the
						// LoopUtteranceInput at the bottom of the page on mobile.
						<div className="flex items-center gap-2">
							<span className="text-xs text-error">{t('flowView.page.deleteConfirm')}</span>
							<ViewerTooltip>
								<Button
									variant="destructive"
									size="sm"
									onClick={handleDelete}
									disabled={deleteObject.isPending || !canWrite}
								>
									{deleteObject.isPending
										? t('flowView.page.deleting')
										: t('shared:action.confirm')}
								</Button>
							</ViewerTooltip>
							<Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>
								{t('shared:action.cancel')}
							</Button>
						</div>
					) : (
						<>
							<DropdownMenu>
								<ViewerTooltip>
									<DropdownMenuTrigger asChild>
										<Button
											variant="ghost"
											size="icon"
											className="h-7 w-7 text-muted-foreground"
											aria-label={t('flowView.tabs.more')}
											disabled={!canWrite}
										>
											<MoreHorizontal size={15} />
										</Button>
									</DropdownMenuTrigger>
								</ViewerTooltip>
								<DropdownMenuContent align="end">
									{createView.open && (
										<DropdownMenuItem
											onSelect={() =>
												createView.open?.({
													kind: 'flow',
													id: loop.id,
													name: loop.name ?? t('flowView.page.untitled'),
												})
											}
										>
											<LayoutDashboard size={14} /> {CREATE_VIEW_LABEL}
										</DropdownMenuItem>
									)}
									<DropdownMenuItem
										onSelect={togglePause}
										disabled={updateObject.isPending || !canWrite}
									>
										{isPaused ? (
											<>
												<Play size={14} /> {t('flowView.page.resumeFlow')}
											</>
										) : (
											<>
												<Pause size={14} /> {t('flowView.page.pauseFlow')}
											</>
										)}
									</DropdownMenuItem>
									{install?.isLocked && (
										<DropdownMenuItem onSelect={() => setForkOpen(true)}>
											<GitFork size={14} /> {t('flowView.page.forkFlow')}
										</DropdownMenuItem>
									)}
									{install && (
										<DropdownMenuItem
											onSelect={() => setUninstallOpen(true)}
											className="text-error focus:text-error"
										>
											<Trash2 size={14} /> {t('flowView.page.removeFromWorkspace')}
										</DropdownMenuItem>
									)}
									<DropdownMenuItem
										onSelect={() => setConfirmDelete(true)}
										disabled={!canWrite}
										className="text-error focus:text-error"
									>
										<Trash2 size={14} /> {t('flowView.page.deleteFlow')}
									</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
						</>
					)
				}
			/>
			<div className="flex w-full min-w-0 flex-col">
				<EditableTitle
					value={loop.name}
					entityId={loop.id}
					onChange={object && canWrite ? handleUpdateTitle : undefined}
					ariaLabel={t('flowView.page.flowTitle')}
					placeholder={t('flowView.page.untitled')}
					className="text-[clamp(24px,3vw,33px)]"
				/>
				{object && <ObjectLockControls object={object} workspaceId={workspaceId} />}

				{/* The loop's promise, written the same way an object's document body
				    is — the description IS the summary now. */}
				{object && (
					// Pulled up under the title, as the prototype sets the promise close to it.
					<div className="-mt-4 [&_p]:text-base [&_p]:leading-[1.45]">
						<ObjectDetailBody
							object={object}
							workspaceId={workspaceId}
							onContentChange={handleUpdateContent}
						/>
					</div>
				)}
				{objectFailed && (
					<LoopBlockError
						className="mt-4"
						message={t('flowView.page.descriptionFailed')}
						onRetry={() => objectQuery.refetch?.()}
					/>
				)}

				{isInstalledFromMarketplace && (
					<Link
						to="/$workspaceId/marketplace"
						params={{ workspaceId }}
						className="mt-3 text-[13px] leading-[1.55] text-muted-foreground hover:text-foreground hover:underline"
					>
						{t('flowView.page.installedFromMarketplace')}
					</Link>
				)}
				{install && <InstalledFlowStatus install={install} />}
				{install && (
					<UninstallDialog
						open={uninstallOpen}
						onOpenChange={setUninstallOpen}
						workspaceId={workspaceId}
						installedLoopId={install.id}
						loopName={loop.name ?? t('flowView.page.thisFlow')}
						isLocked={install.isLocked}
						// Removing everything deletes this flow too, so leave its page.
						onRemoved={(keepItems) => {
							if (!keepItems) navigate({ to: '/$workspaceId/loops', params: { workspaceId } })
						}}
					/>
				)}
				{install?.isLocked && (
					<ForkDialog
						open={forkOpen}
						onOpenChange={setForkOpen}
						workspaceId={workspaceId}
						installedLoopId={install.id}
						loopName={loop.name ?? t('flowView.page.thisFlow')}
						installedVersion={install.installedVersion}
						pendingVersion={install.hasUpdate ? install.availableVersion : null}
					/>
				)}

				<div className="mt-4 flex flex-wrap items-center gap-2">
					<DropdownMenu>
						<ViewerTooltip>
							<DropdownMenuTrigger asChild>
								<button
									type="button"
									data-testid="loop-pill"
									disabled={!canWrite || !object}
									aria-label={t('flowView.page.stage', { label: loopPillStyle(loop.status).label })}
									className="inline-flex h-9 items-center gap-2 rounded-full border border-border px-3.5 text-[13.5px] font-semibold text-foreground disabled:cursor-default"
								>
									<span
										aria-hidden="true"
										className={cn(
											'size-2 rounded-full',
											pill.dot,
											isLiveLoopPill(loop.pill) && 'animate-pulse',
										)}
									/>
									{loopPillStyle(loop.status).label}
									{canWrite && object && (
										<ChevronDown size={11} aria-hidden="true" className="text-muted-foreground" />
									)}
								</button>
							</DropdownMenuTrigger>
						</ViewerTooltip>
						<DropdownMenuContent align="start">
							{LOOP_STAGES.map((stage) => (
								<DropdownMenuItem
									key={stage}
									onClick={() => handleChangeStage(stage)}
									className="gap-2"
								>
									<span>{LOOP_PILL_STYLES[stage].label}</span>
									{loop.status === stage && (
										<Check size={13} className="ml-auto" aria-hidden="true" />
									)}
								</DropdownMenuItem>
							))}
						</DropdownMenuContent>
					</DropdownMenu>
					{driver &&
						(driver.type === 'agent' ? (
							<Link
								to="/$workspaceId/agents/$agentId"
								params={{ workspaceId, agentId: driver.id }}
								data-testid="loop-driver"
								className="inline-flex h-9 items-center gap-2 rounded-full border border-border px-3.5 text-[13.5px] transition-colors hover:bg-accent/50 focus-visible:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							>
								<ActorAvatar id={driver.id} name={driver.name} type={driver.type} />
								<span className="font-semibold text-foreground">{driver.name}</span>
							</Link>
						) : (
							<span
								data-testid="loop-driver"
								className="inline-flex h-9 items-center gap-2 rounded-full border border-border px-3.5 text-[13.5px]"
							>
								<ActorAvatar id={driver.id} name={driver.name} type={driver.type} />
								<span className="font-semibold text-foreground">{driver.name}</span>
							</span>
						))}
					{needsYouRows.length > 0 && (
						<span
							data-testid="loop-decisions-chip"
							className="inline-flex h-9 items-center rounded-full border border-border px-3.5 text-[13.5px] font-semibold text-foreground"
						>
							{t('flowView.page.decisionsNeeded', { count: needsYouRows.length })}
						</span>
					)}
					<LoopTags
						tags={loop.tags}
						canWrite={canWrite && !!object}
						onChange={handleUpdateTags}
						suggestions={tagSuggestions}
					/>
				</div>

				<div className="mt-6">
					<LoopDetailTabs
						tabs={[
							// Custom views come first, the briefing ahead of the rest, with a hairline
							// between them and the built-in tabs.
							...(hasBriefings
								? [
										{
											value: 'briefings',
											label: pinnedBriefing?.name ?? t('flowView.page.tabBriefings'),
										},
									]
								: []),
							...viewTabs.map((v) => ({ value: v.value, label: v.name })),
							{
								value: 'overview',
								label: t('flowView.page.tabOverview'),
								count: needsYouRows.length,
								startsGroup: hasBriefings || viewTabs.length > 0,
							},
							{ value: 'items', label: t('flowView.page.tabItems'), count: itemCount },
							{ value: 'activity', label: t('flowView.page.tabActivity') },
							{ value: 'setup', label: t('flowView.page.tabSetup') },
						]}
						value={activeTab}
						onChange={setTab}
						onAdd={canWrite && object && viewBuilder ? handleNewView : undefined}
						addLabel={t('flowView.page.askNewView')}
					/>
				</div>

				{activeTab === 'overview' && (
					<div role="tabpanel" className="mt-8 flex flex-col gap-8">
						{/* Stable aria-live wrapper for the D3 AskBanner. The wrapper element
				    is permanent so screen readers announce the banner appearance
				    without racing the DOM swap — banner content swaps in and out of
				    the wrapper, the wrapper does not swap. Never put aria-live on
				    the banner. */}
						<div
							aria-live="polite"
							aria-atomic="true"
							data-testid="ask-banner-live-region"
							className={cn(askBannerVisible ? '' : 'sr-only')}
						>
							{askBannerVisible && (
								<AskBanner
									agentName={askAgentName}
									askText={askText}
									jumpHref={decideJumpHref}
									onDecideClick={handleDecideClick}
									pendingCount={pendingCount}
									avatarId={askAgentActor?.id}
									avatarType={askAvatarType}
								/>
							)}
						</div>

						{isPreFirstRun && (
							<div>
								<LoopFirstRunBanner triggers={loopTriggers} />
							</div>
						)}

						<TargetsAndOwners
							loop={loop}
							actors={actors}
							period={period}
							onPeriodChange={(next) => handlePeriodChange(next, 'targets')}
							loading={loopPeriodLoading}
							failed={isLoopError && Boolean(loop)}
							onRetry={() => refetchLoop()}
						/>

						<SetupBlock label={t('flowView.page.endsWhen')} text={loop.closeCondition} />

						<SetupBlock label={t('flowView.page.latestActivity')}>
							{activityFailed ? (
								<LoopBlockError
									message={t('flowView.page.latestActivityFailed')}
									onRetry={() => activityQuery.refetch?.()}
								/>
							) : activityQuery.isLoading ? (
								<Skeleton className="h-6 w-full" />
							) : activityEvents?.[0] ? (
								<ActivityItem event={activityEvents[0]} compact />
							) : (
								<p className="text-[14px] leading-[1.55] text-foreground">
									{t('flowView.page.noActivity')}
								</p>
							)}
						</SetupBlock>

						{isInstalledFromMarketplace && (
							<ReceiptRoutesPanel workspaceId={workspaceId} loopId={loopId} />
						)}

						<LoopDecisions
							workspaceId={workspaceId}
							rows={needsYouRows.map(({ item, ask }) => ({
								item,
								ask: {
									title: ask.title,
									createdAt: ask.createdAt,
									sourceActorId: ask.sourceActorId,
								},
							}))}
							actors={actors}
							messageLabel={driver?.name}
							onMessage={handleMessageDriver}
						/>
					</div>
				)}

				{activeView && (
					<div role="tabpanel" className="mt-8 min-w-0">
						<LoopViewTab
							key={activeView.value}
							workspaceId={workspaceId}
							loopId={loopId}
							fileId={activeView.fileId}
							name={activeView.name}
							onRename={
								canWrite && object ? (name) => handleRenameView(activeView.fileId, name) : undefined
							}
							onRemove={
								canWrite && object ? () => void handleRemoveView(activeView.fileId) : undefined
							}
							busy={updateObject.isPending}
							period={period}
							onPeriodChange={(next) => handlePeriodChange(next, 'results_tab')}
						/>
					</div>
				)}

				{activeTab === 'briefings' && hasBriefings && (
					<div role="tabpanel" className="mt-8 min-w-0">
						<LoopBriefingTab workspaceId={workspaceId} pages={briefingPages} />
					</div>
				)}

				{activeTab === 'items' && (
					<div role="tabpanel" className="mt-4 flex min-w-0 flex-col">
						{edgesFailed || childrenFailed ? (
							<LoopBlockError
								message={t('flowView.page.itemsFailed')}
								onRetry={() => childrenQuery.refetch?.()}
							/>
						) : edgesQuery.isLoading || childrenQuery.isLoading ? (
							<div className="flex flex-col gap-2">
								<Skeleton className="h-10 w-full" />
								<Skeleton className="h-10 w-full" />
								<Skeleton className="h-10 w-full" />
							</div>
						) : sortedChildren.length === 0 ? (
							<EmptyState
								title={t('flowView.page.noItems')}
								description={t('flowView.page.noItemsHint')}
							/>
						) : (
							<ListView
								data={sortedChildren}
								workspaceId={workspaceId}
								actors={actors}
								grouping={ITEMS_GROUPING}
								rowSelection={itemSelection}
								onRowSelectionChange={setItemSelection}
								columnVisibility={ITEMS_COLUMNS}
								expanded={itemGroupsOpen}
								onExpandedChange={setItemGroupsOpen}
							/>
						)}
					</div>
				)}

				{activeTab === 'activity' && object && (
					<div role="tabpanel" className="mt-8">
						{activityFailed && (
							<LoopBlockError
								className="mb-3"
								message={t('flowView.page.recentActivityFailed')}
								onRetry={() => activityQuery.refetch?.()}
							/>
						)}
						<TimelineTab
							object={object}
							loopUnread={{ loopId }}
							additionalEvents={activityEvents}
						/>
					</div>
				)}

				{activeTab === 'setup' && (
					<div role="tabpanel" className="mt-8 flex flex-col gap-8">
						<LoopStats
							loop={loop}
							cyclesRunning={cyclesRunning}
							asksWaiting={asksWaiting}
							nextFire={nextFire}
						/>
						<SetupBlock label={t('flowView.page.startsWhen')} text={loop.entryCondition} />
						<SetupBlock label={t('flowView.page.endsWhen')} text={loop.closeCondition} />
						<div>
							{flowFailed ? (
								<LoopBlockError
									message={t('flowView.page.runsFailed')}
									onRetry={() => {
										for (const [failed, query] of [
											[triggersFailed, triggersQuery],
											[actorsFailed, actorsQuery],
										] as const) {
											if (failed) query.refetch?.()
										}
									}}
								/>
							) : (
								<LoopFlow
									workspaceId={workspaceId}
									triggers={loopTriggers}
									actors={actors}
									loop={loop}
									onAddTrigger={canWrite && object ? handleAddTrigger : undefined}
									addingTrigger={addingTrigger}
								/>
							)}
						</div>
					</div>
				)}

				<LoopUtteranceInput
					ref={composerRef}
					loop={loop}
					placeholder={
						driver
							? t('flowView.page.messageDriver', {
									driver: driver.name,
									flow: loop.name ?? t('flowView.page.thisFlow'),
								})
							: undefined
					}
					agent={driver?.type === 'agent' ? { id: driver.id, name: driver.name } : undefined}
					onUtterance={handleUtterance}
				>
					{proposedEdit && (
						<LoopProposedEdit
							utterance={proposedEdit.utterance}
							rows={proposedEdit.rows}
							nextPlan={proposedEdit.nextPlan}
							onApply={applyProposedEdit}
							onDismiss={() => setProposedEdit(null)}
							applying={updateObject.isPending}
						/>
					)}
				</LoopUtteranceInput>
			</div>
		</>
	)
}
