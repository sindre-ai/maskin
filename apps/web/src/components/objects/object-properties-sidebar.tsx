import { ActorAvatar } from '@/components/shared/actor-avatar'
import { RelativeTime } from '@/components/shared/relative-time'
import { StatusBadge } from '@/components/shared/status-badge'

import { Button } from '@/components/ui/button'
import { Sidebar, SidebarContent, SidebarHeader, useSidebar } from '@/components/ui/sidebar'
import { useActors } from '@/hooks/use-actors'
import { useNotifications } from '@/hooks/use-notifications'
import { useObjectFlow } from '@/hooks/use-object-flow'
import type { ObjectWorkState } from '@/hooks/use-object-work-state'
import { useObjectGraph } from '@/hooks/use-objects'
import { useSubscribe, useSubscribers, useUnsubscribe } from '@/hooks/use-subscriptions'
import type {
	ActorListItem,
	FileDetail,
	MemberResponse,
	ObjectResponse,
	RelationshipResponse,
} from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { fileTypeLabel, formatSize } from '@/lib/file-utils'
import i18n from '@/lib/i18n'
import { readDue } from '@/lib/object-detail-meta'
import { Link } from '@tanstack/react-router'
import { X } from 'lucide-react'
import { useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { MetadataProperties } from './metadata-properties'
import { ObjectFiles } from './object-files'
import { OwnerSelect, StatusSelect } from './property-selects'

/**
 * Right-side object detail sidebar. Fully off-canvas when collapsed — no
 * persistent rail; the PageHeader's own PanelRight button is the collapsed
 * entry point (see `headerActions` in `object-document.tsx`). Expanded, it
 * renders a core-fields summary (driver, status, attention, type, created,
 * updated) reusing the same editable pickers as the hero, then Custom fields
 * / Subscribed / Files sections.
 */
export function ObjectPropertiesSidebar({
	object,
	workspaceId,
	relationships,
	statuses,
	members,
	onUpdateStatus,
	onUpdateDriver,
	workState,
}: {
	object: ObjectResponse
	workspaceId: string
	/** Shared object page only (work-state-roll-up flag): adds the stalled value, Session, and Tasks or Bet rows. */
	workState?: ObjectWorkState
	relationships?: {
		asSource: RelationshipResponse[]
		asTarget: RelationshipResponse[]
	}
	/** Only the legacy ObjectDocument host passes these: its page has no status pill, so the
	 *  drawer keeps a status row. The item page (v16) omits them. */
	statuses?: string[]
	members?: MemberResponse[]
	onUpdateStatus?: (status: string) => void
	onUpdateDriver: (driver: string | null) => void
}) {
	const { t } = useTranslation('objects')
	const { data: actors } = useActors(workspaceId)
	const flow = useObjectFlow(workspaceId, object.id)
	const due = readDue(object)
	const creatorName = actors?.find((a) => a.id === object.createdBy)?.name
	const { data: pendingAsks } = useNotifications(workspaceId, { type: 'needs_input' })
	const currentActorId = getStoredActor()?.id
	// "Needs you" is a personalised signal, so only asks explicitly targeting
	// the reader count — an ask addressed to an agent (e.g. an @mention pulling
	// another agent into the loop) is still pending in the workspace but has
	// nothing for the human to do on this object.
	const needsYou = (pendingAsks ?? []).some(
		(n) => n.objectId === object.id && n.status === 'pending' && n.targetActorId === currentActorId,
	)

	return (
		<Sidebar
			side="right"
			collapsible="offcanvas"
			// `pointer-events-auto` re-enables input handling — the provider
			// wrapper sets `pointer-events-none` so the fixed layer doesn't
			// intercept clicks in the empty right gutter.
			className="pointer-events-auto"
		>
			<SidebarHeader className="flex-row items-center justify-between gap-2 border-b border-border px-3 py-2">
				<span className="eyebrow">{t('detail.sidebar.title')}</span>
				<CollapseToggle />
			</SidebarHeader>
			<SidebarContent className="min-h-0 flex-1 overflow-y-auto px-3 py-3.5">
				<div className="flex flex-col">
					{/* v16 rows: type, owner, flow, due, created, updated. Status is the
					    pill on the page, and a working agent is the banner above the tabs,
					    so neither repeats here. A row whose data is missing is not drawn. */}
					<CorePropertyRow label="type">
						<span className="text-[12.5px] font-semibold text-secondary-foreground">
							{t(`detail.typeName.${object.type}`, { defaultValue: object.type })}
						</span>
					</CorePropertyRow>
					{members && (
						<CorePropertyRow label="owner">
							<OwnerSelect
								members={members}
								currentOwnerId={object.driver ?? null}
								onChange={onUpdateDriver}
								variant="row"
								compact
							/>
						</CorePropertyRow>
					)}
					{onUpdateStatus && statuses && (
						<CorePropertyRow label="status">
							{statuses.length > 0 ? (
								<StatusSelect
									current={object.status}
									options={statuses}
									onChange={onUpdateStatus}
									variant="row"
								/>
							) : (
								<StatusBadge status={object.status} />
							)}
						</CorePropertyRow>
					)}
					{/* `attention` says who the object is waiting on (mockup `odCore`). */}
					{needsYou && (
						<CorePropertyRow label="attention">
							<span className="text-[12.5px] font-semibold text-warning">
								{t('detail.sidebar.needsYou')}
							</span>
						</CorePropertyRow>
					)}
					{!needsYou && workState?.result?.state === 'stalled' && (
						<CorePropertyRow label="attention">
							<span className="text-[12.5px] font-semibold text-status-in_review-text">
								{t('workState.stalled')}
							</span>
						</CorePropertyRow>
					)}
					{workState && (
						<WorkStateRows object={object} workspaceId={workspaceId} workState={workState} />
					)}
					{flow && (
						<CorePropertyRow label="flow">
							<Link
								to="/$workspaceId/loops/$loopId"
								params={{ workspaceId, loopId: flow.id }}
								className="block truncate text-[12.5px] font-semibold text-secondary-foreground hover:underline"
							>
								{flow.name}
							</Link>
						</CorePropertyRow>
					)}
					{due && (
						<CorePropertyRow label="due">
							<span className="text-[12.5px] font-semibold text-secondary-foreground">{due}</span>
						</CorePropertyRow>
					)}
					<CorePropertyRow label="created">
						{/* `<when> · <who>` — the mockup pairs the date with its author. */}
						<span className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-semibold text-muted-foreground">
							<RelativeTime date={object.createdAt} />
							{creatorName && (
								<>
									<span aria-hidden="true">·</span>
									<span className="truncate">{creatorName}</span>
								</>
							)}
						</span>
					</CorePropertyRow>
					{shouldShowUpdatedChip(object.createdAt, object.updatedAt) && (
						<CorePropertyRow label="updated">
							<RelativeTime
								date={object.updatedAt}
								className="text-[12.5px] font-semibold text-muted-foreground"
							/>
						</CorePropertyRow>
					)}
				</div>

				<div className="mt-5 border-t border-border pt-5">
					<SectionLabel>{t('detail.sidebar.customFields')}</SectionLabel>
					<div className="mt-2">
						<MetadataProperties object={object} />
					</div>
				</div>

				<div className="mt-5 border-t border-border pt-5">
					<SubscribedSection object={object} workspaceId={workspaceId} />
				</div>

				<div className="mt-5 border-t border-border pt-5">
					<ObjectFiles
						workspaceId={workspaceId}
						objectId={object.id}
						objectType={object.type}
						relationships={relationships}
					/>
				</div>
			</SidebarContent>
		</Sidebar>
	)
}

/**
 * SUBSCRIBED (mockup 1470–1482): a header note, then one row per subscriber
 * with the reason they are on it, then the subscribe control. The reason is
 * read off the object itself (driver / author / the viewer), never invented.
 */
function SubscribedSection({
	object,
	workspaceId,
}: {
	object: ObjectResponse
	workspaceId: string
}) {
	const { t } = useTranslation('objects')
	const { data: subscribers } = useSubscribers(workspaceId, 'object', object.id)
	const { data: graph } = useObjectGraph(workspaceId, object.id)
	const { data: actors } = useActors(workspaceId)
	const subscribe = useSubscribe(workspaceId)
	const unsubscribe = useUnsubscribe(workspaceId)
	const currentActorId = getStoredActor()?.id

	// Everyone who gets timeline updates, in the mockup's order (8394–8400):
	// you, then the driver, then whoever has posted here. The subscriber list
	// alone under-reports it — the driver and the agents posting to the object
	// are on it whether or not they ever pressed Subscribe.
	const rows = useMemo(() => {
		const byId = new Map<string, ActorListItem>()
		for (const actor of actors ?? []) byId.set(actor.id, actor)

		const ordered: string[] = []
		const push = (id: string | null | undefined) => {
			if (!id || ordered.includes(id) || !byId.has(id)) return
			ordered.push(id)
		}

		if (object.is_subscribed) push(currentActorId)
		push(object.driver)
		for (const actor of subscribers?.actors ?? []) push(actor.id)
		for (const event of graph?.events ?? []) {
			if (event.action === 'commented') push(event.actorId)
		}

		return ordered.slice(0, 5).map((id) => byId.get(id) as ActorListItem)
	}, [actors, subscribers, graph, object.is_subscribed, object.driver, currentActorId])

	return (
		<div className="flex flex-col">
			<div className="flex items-center gap-2">
				<SectionLabel>{t('detail.sidebar.subscribed')}</SectionLabel>
				<span className="min-w-0 flex-1 truncate text-[10.5px] text-muted-foreground">
					{object.is_subscribed
						? t('detail.sidebar.subscribedAll')
						: t('detail.sidebar.subscribedNot')}
				</span>
			</div>
			{rows.length > 0 && (
				<ul className="mt-2 flex flex-col">
					{rows.map((actor) => (
						<li key={actor.id} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5">
							<ActorAvatar
								id={actor.id}
								name={actor.name}
								type={actor.type}
								className="size-[22px] shrink-0 text-[9px]"
							/>
							<span className="min-w-0 flex-1 leading-tight">
								<span className="block truncate text-[12.5px] font-semibold text-foreground">
									{actor.name}
								</span>
								<span className="block truncate text-[10.5px] text-muted-foreground">
									{subscriberReason(actor.id, object, currentActorId)}
								</span>
							</span>
						</li>
					))}
				</ul>
			)}
			{/* A labelled control, not an avatar stack — the rows above already
			    say who is on it (mockup 1445). */}
			<Button
				type="button"
				variant="outline"
				size="sm"
				className="mt-2 h-auto self-start rounded-lg px-2.5 py-1.5 text-[11.5px] font-semibold text-muted-foreground"
				disabled={subscribe.isPending || unsubscribe.isPending}
				onClick={() =>
					object.is_subscribed
						? unsubscribe.mutate({ entityType: 'object', entityId: object.id })
						: subscribe.mutate({ entityType: 'object', entityId: object.id })
				}
			>
				{object.is_subscribed ? t('detail.sidebar.unsubscribe') : t('detail.sidebar.subscribe')}
			</Button>
		</div>
	)
}

/** Why this actor is on the object — the mockup's per-row sub-line. */
function subscriberReason(
	actorId: string,
	object: ObjectResponse,
	currentActorId: string | undefined,
): string {
	if (actorId === currentActorId) return i18n.t('objects:detail.sidebar.reasonOwn')
	if (actorId === object.driver) return i18n.t('objects:detail.sidebar.reasonDrives')
	if (actorId === object.createdBy) return i18n.t('objects:detail.sidebar.reasonCreated')
	return i18n.t('objects:detail.sidebar.reasonPosts')
}

// The drawer's mono section markers (mockup 1437, 1479, 1490).
function SectionLabel({ children }: { children: React.ReactNode }) {
	return <h3 className="eyebrow">{children}</h3>
}

/** The session, and the bet's tasks or the task's bet. Same words as the spec: 2 running, None running, Live session, Last session. */
function WorkStateRows({
	object,
	workspaceId,
	workState,
}: {
	object: ObjectResponse
	workspaceId: string
	workState: ObjectWorkState
}) {
	const { t } = useTranslation('objects')
	const isBet = object.type === 'bet'
	const ready = workState.status === 'ready' && workState.result
	const running = workState.result?.byState?.working.length ?? 0
	const linkClass =
		'block truncate text-[12.5px] font-semibold text-secondary-foreground hover:underline'

	let session: React.ReactNode = t('detail.sidebar.noneRunning')
	if (isBet) {
		session = ready
			? running > 0
				? t('detail.sidebar.running', { count: running })
				: t('detail.sidebar.noneRunning')
			: '…'
	} else if (object.activeSessionId) {
		session = (
			<Link
				to="/$workspaceId/sessions/$sessionId"
				params={{ workspaceId, sessionId: object.activeSessionId }}
				className={linkClass}
			>
				{t('detail.sidebar.liveSession')}
			</Link>
		)
	} else if (object.last_session) {
		session = (
			<Link
				to="/$workspaceId/sessions/$sessionId"
				params={{ workspaceId, sessionId: object.last_session.id }}
				className={linkClass}
			>
				{t('detail.sidebar.lastSession')}
			</Link>
		)
	}

	return (
		<>
			<CorePropertyRow label="session">
				<span className="text-[12.5px] font-semibold text-secondary-foreground">{session}</span>
			</CorePropertyRow>
			{isBet && (
				<CorePropertyRow label="tasks">
					<span className="text-[12.5px] font-semibold text-secondary-foreground">
						{ready
							? t('detail.sidebar.tasksDone', {
									done: workState.result?.done ?? 0,
									total: workState.result?.total ?? 0,
								})
							: '…'}
					</span>
				</CorePropertyRow>
			)}
			{object.type === 'task' && workState.parentBet && (
				<CorePropertyRow label="bet">
					<Link
						to="/$workspaceId/objects/$objectId"
						params={{ workspaceId, objectId: workState.parentBet.id }}
						className={linkClass}
					>
						{workState.parentBet.title ?? t('detail.sidebar.untitled')}
					</Link>
				</CorePropertyRow>
			)}
		</>
	)
}

// 84px label column, mockup 1383.
export function CorePropertyRow({ label, children }: { label: string; children: React.ReactNode }) {
	const { t } = useTranslation('objects')
	return (
		<div className="flex items-center gap-2.5 py-1">
			<span className="w-[84px] shrink-0 truncate text-[11.5px] text-muted-foreground">
				{t(`detail.sidebar.row.${label.replace(' ', '_')}`, { defaultValue: label })}
			</span>
			<div className="min-w-0 flex-1">{children}</div>
		</div>
	)
}

// A rail-friendly toggle in the sidebar header: PanelRight icon button that
// collapses the sidebar fully off-canvas (no persistent rail).
export function CollapseToggle({ buttonRef }: { buttonRef?: React.Ref<HTMLButtonElement> }) {
	const { t } = useTranslation('objects')
	const { toggleSidebar, state, isMobile, openMobile } = useSidebar()
	// A phone opens the drawer as a sheet, which has its own open bit.
	const expanded = isMobile ? openMobile : state === 'expanded'
	return (
		<Button
			ref={buttonRef}
			type="button"
			variant="ghost"
			size="icon"
			className="size-7 text-muted-foreground"
			onClick={toggleSidebar}
			aria-label={expanded ? t('detail.sidebar.collapse') : t('detail.sidebar.expand')}
			aria-expanded={expanded}
		>
			<X size={16} />
		</Button>
	)
}

function shouldShowUpdatedChip(createdAt: string | null, updatedAt: string | null): boolean {
	if (!updatedAt) return false
	if (!createdAt) return true
	const created = Date.parse(createdAt)
	const updated = Date.parse(updatedAt)
	if (!Number.isFinite(created) || !Number.isFinite(updated)) return false
	return updated - created >= 60_000
}

/**
 * The file page's version of the drawer: the same shell and rows as the item page, with the
 * rows a file has. Closed on every visit; the page owns the open state. Focus moves to the
 * close button when it opens, and Escape closes it.
 */
export function FilePropertiesSidebar({
	file,
	authorName,
	open,
	onEscape,
}: {
	file: FileDetail
	authorName: string | null
	open: boolean
	onEscape: () => void
}) {
	const { t } = useTranslation('objects')
	const closeRef = useRef<HTMLButtonElement>(null)
	const { isMobile } = useSidebar()
	useEffect(() => {
		if (open) closeRef.current?.focus()
	}, [open])

	return (
		<Sidebar side="right" collapsible="offcanvas" className="pointer-events-auto">
			{/* On a phone the primitive's Sheet is already the dialog. */}
			<div
				role={isMobile ? undefined : 'dialog'}
				aria-label={isMobile ? undefined : t('detail.sidebar.title')}
				className="flex min-h-0 flex-1 flex-col"
				onKeyDown={(e) => {
					if (e.key !== 'Escape') return
					e.stopPropagation()
					onEscape()
				}}
			>
				<SidebarHeader className="flex-row items-center justify-between gap-2 border-b border-border px-3 py-2">
					<span className="eyebrow">{t('detail.sidebar.titleLower')}</span>
					<CollapseToggle buttonRef={closeRef} />
				</SidebarHeader>
				<SidebarContent className="min-h-0 flex-1 overflow-y-auto px-3 py-3.5">
					<div className="flex flex-col">
						<CorePropertyRow label="name">
							<span className="block break-words text-[12.5px] font-semibold text-secondary-foreground">
								{file.name}
							</span>
						</CorePropertyRow>
						<CorePropertyRow label="type">
							<span className="text-[12.5px] font-semibold text-secondary-foreground">
								{fileTypeLabel(file)}
							</span>
						</CorePropertyRow>
						<CorePropertyRow label="size">
							<span className="text-[12.5px] font-semibold text-secondary-foreground">
								{formatSize(file.sizeBytes)}
							</span>
						</CorePropertyRow>
						{authorName && (
							<CorePropertyRow label="added by">
								<span className="block truncate text-[12.5px] font-semibold text-secondary-foreground">
									{authorName}
								</span>
							</CorePropertyRow>
						)}
						<CorePropertyRow label="added">
							<RelativeTime
								date={file.createdAt}
								className="text-[12.5px] font-semibold text-muted-foreground"
							/>
						</CorePropertyRow>
					</div>
				</SidebarContent>
			</div>
		</Sidebar>
	)
}
