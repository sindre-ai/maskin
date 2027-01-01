import { SessionDetailPanel } from '@/components/agents/session-detail-panel'
import { EditableTitle } from '@/components/shared/editable-title'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useCreateViewWithAgent } from '@/hooks/use-create-view-with-agent'
import { useDuration } from '@/hooks/use-duration'
import { useSession } from '@/hooks/use-sessions'
import type { MemberResponse, ObjectResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { getStatusColor, getTypeColor, statusLabel, typeIcons, typeLabel } from '@/lib/constants'
import { createViewRequest } from '@/lib/create-view-message'
import { deriveObjectSessionBadge } from '@/lib/object-session-badge'
import { Link } from '@tanstack/react-router'
import { Clock, PanelRight } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AuxiliaryActionMenu } from './auxiliary-action-menu'
import { DetailMetaStar } from './detail-meta-row'
import { OwnerSelect, StatusSelect } from './property-selects'

interface ObjectDetailBarActionsProps {
	object: ObjectResponse
	workspaceId: string
	onDeleteRequest: () => void
	onArchiveRequest?: () => void
	/** Opens/closes the properties drawer (mockup 1037). Rendered only when the
	 *  host wires it — the MCP-app embed has no drawer. */
	onTogglePropertiesRequest?: () => void
	propertiesOpen?: boolean
}

/**
 * The two icon affordances the detail bar carries (mockup 1036–1039): the
 * properties-drawer toggle and the overflow menu, both 28px squares on a
 * hairline. The bar itself — `Objects › <name>` — is the shared nav's detail
 * variant, which this cluster is published into as `actions`.
 */
export function ObjectDetailBarActions({
	object,
	workspaceId,
	onDeleteRequest,
	onArchiveRequest,
	onTogglePropertiesRequest,
	propertiesOpen,
}: ObjectDetailBarActionsProps) {
	const { t } = useTranslation('objects')
	const [menuOpen, setMenuOpen] = useState(false)
	const createView = useCreateViewWithAgent()

	return (
		// Mockup order (919–950): the overflow menu, then the drawer toggle. The
		// split New button follows, rendered by the shared nav so this route uses
		// the same one as every other screen.
		<div className="flex shrink-0 items-center gap-2">
			<AuxiliaryActionMenu
				object={object}
				onDeleteRequest={onDeleteRequest}
				onArchiveRequest={onArchiveRequest}
				onCreateViewRequest={createViewRequest(createView.open, object)}
				workspaceId={workspaceId}
				open={menuOpen}
				onOpenChange={setMenuOpen}
			/>
			{onTogglePropertiesRequest && (
				<Button
					variant="outline"
					size="icon"
					className={cn(
						'size-7 shrink-0 rounded-lg text-muted-foreground',
						propertiesOpen && 'bg-secondary text-foreground',
					)}
					onClick={onTogglePropertiesRequest}
					aria-label={t('detail.header.properties')}
					aria-expanded={propertiesOpen}
				>
					<PanelRight className="size-3.5" />
				</Button>
			)}
		</div>
	)
}

/**
 * Type glyph and word, status chip and driver chip on one 11.5px meta line,
 * then the title (mockup 1056–1096). Lives inside the reader column, not the
 * bar — the mockup reads type/state/owner before the h1. Hosts
 * [data-hero-status-trigger] for the sticky-nav sprout-back.
 */
/**
 * The read-only reading of the status pill (mockup `odSkCaret` is empty when a
 * type carries no schema statuses): same shape as the picker, no caret, not a
 * control — the object still says what state it is in.
 */
function StatusPill({ status }: { status: string }) {
	const { t } = useTranslation('objects')
	const tone = getStatusColor(status)
	return (
		<span className="inline-flex items-center gap-1.5 rounded-[7px] border border-transparent px-2 py-[3px]">
			<span className={cn('shrink-0', tone.text)}>
				<span aria-hidden="true" className="block size-[7px] rounded-full bg-current" />
			</span>
			<span className="text-muted-foreground">{t('detail.header.status')}</span>
			<span className="font-semibold capitalize text-secondary-foreground">
				{statusLabel(status)}
			</span>
		</span>
	)
}

/**
 * D6 — the amber `⏸ PAUSED · UPGRADE` chip on the object-detail meta row.
 * Rendered only when the workspace-scoped `useUsageState()` selector returns
 * `credits_state === 'empty'`. Top-up is closed, so the chip says Upgrade like
 * the left-nav trial card and opens the same place (Billing), with the percent
 * flag on or off. `role="status"` + polite live region reads the flip on first
 * render; SSE-driven billing invalidation (session lifecycle events) drives the
 * subsequent re-renders without a page reload.
 */
export function PausedNoCreditsChip({ workspaceId }: { workspaceId: string }) {
	const { t } = useTranslation('objects')
	return (
		<Link
			to="/$workspaceId/settings/billing"
			params={{ workspaceId }}
			// biome-ignore lint/a11y/useSemanticElements: the chip is also a link,
			// so it must remain an <a>; role=status carries the D6 accessibility
			// contract without changing the element.
			role="status"
			aria-live="polite"
			aria-label={t('detail.header.pausedLabel')}
			title={t('detail.header.pausedTitle')}
			className={cn(
				'inline-flex items-center gap-1 rounded-[7px] px-2 py-[3px] font-semibold',
				// Amber chip, no border — matches the retired trial-expired banner
				// tone (bg-warning/10 + text-warning) so both credit surfaces speak
				// with one voice.
				'bg-warning/15 text-warning transition-colors hover:bg-warning/25',
			)}
		>
			{/* The leading U+23F8 double-vertical-bar stays inline with the label so
			    screen readers announce the aria-label rather than the glyph. */}
			<span aria-hidden="true">⏸</span>
			<span>{t('detail.header.pausedChip')}</span>
		</Link>
	)
}

/** "Running · 2m": whole minutes, seconds only in the first minute. */
function formatRunningTime(ms: number): string {
	const minutes = Math.floor(ms / 60000)
	if (minutes < 1) return `${Math.max(0, Math.floor(ms / 1000))}s`
	if (minutes < 60) return `${minutes}m`
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

const CHIP_BASE =
	'inline-flex items-center gap-1.5 rounded-[7px] border px-2 py-[3px] font-semibold'
const RUNNING_CHIP =
	'border-transparent bg-status-in_progress-bg text-status-in_progress-text transition-opacity hover:opacity-80 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50'

/**
 * The Running chip. Until the session has loaded it links to the session page, as before. Once it
 * has, it reads "Running · 2m" and opens the Watch panel. The chip itself is drawn from the item
 * and never waits on the session: if the session does not load, the link stays.
 */
function RunningChip({ sessionId, workspaceId }: { sessionId: string; workspaceId: string }) {
	const { t } = useTranslation('objects')
	const { data: session } = useSession(sessionId, workspaceId)
	const time = useDuration(session?.startedAt, formatRunningTime)
	// The panel (and its log fetches) is only mounted once someone has opened it.
	const [panelMounted, setPanelMounted] = useState(false)
	const [panelOpen, setPanelOpen] = useState(false)

	if (!session) {
		return (
			<Link
				to="/$workspaceId/sessions/$sessionId"
				params={{ workspaceId, sessionId }}
				title={t('detail.header.openSession')}
				className={cn(CHIP_BASE, RUNNING_CHIP)}
			>
				<Spinner aria-hidden="true" className="size-3 shrink-0 motion-reduce:animate-none" />
				<span className="sr-only">{t('detail.header.statusPrefix')}</span>
				{t('detail.header.running')}
			</Link>
		)
	}

	return (
		<>
			<button
				type="button"
				title={t('detail.header.watchSession')}
				aria-haspopup="dialog"
				onClick={() => {
					setPanelMounted(true)
					setPanelOpen(true)
				}}
				className={cn(CHIP_BASE, RUNNING_CHIP)}
			>
				<Spinner aria-hidden="true" className="size-3 shrink-0 motion-reduce:animate-none" />
				<span className="sr-only">{t('detail.header.statusPrefix')}</span>
				{t('detail.header.running')}
				{/* The time changes every 30 seconds. Hidden from assistive tech so the polite live region
				    announces the state, not a new time every minute. */}
				{time && <span aria-hidden="true">· {time}</span>}
			</button>
			{panelMounted && (
				<SessionDetailPanel
					session={session}
					workspaceId={workspaceId}
					open={panelOpen}
					onOpenChange={setPanelOpen}
				/>
			)}
		</>
	)
}

/**
 * The working badge on the meta line: Running (solid plate, spinning glyph) or Queued (dashed
 * plate, clock), drawn only while the object has an active session. Running opens the Watch panel
 * (or links to the live session until the session has loaded); Queued has nothing to open yet.
 * It is drawn from the session state already in the object payload, so it cannot fail on its own:
 * it never unmounts mid-session. Glyph, motion and solid-versus-dashed carry the state, not colour
 * alone. The words "Status: " are visually hidden text in the chip, not an aria-label, because a
 * label on a span with no role is ignored by many screen readers.
 */
export function SessionStateChip({
	object,
	workspaceId,
}: {
	object: Pick<ObjectResponse, 'activeSessionId' | 'active_session_state'>
	workspaceId: string
}) {
	const { t } = useTranslation('objects')
	const badge = deriveObjectSessionBadge(object)

	let chip: ReactNode = null
	if (badge?.display === 'Queued') {
		chip = (
			<span
				title={t('detail.header.waitingRunner')}
				className={cn(
					CHIP_BASE,
					'border-dashed border-border bg-status-todo-bg text-status-todo-text',
				)}
			>
				<Clock aria-hidden="true" className="size-3 shrink-0" />
				<span className="sr-only">{t('detail.header.statusPrefix')}</span>
				{t('detail.header.queued')}
			</span>
		)
	} else if (badge) {
		chip = <RunningChip sessionId={badge.sessionId} workspaceId={workspaceId} />
	}

	// The polite region stays mounted while the chip comes and goes, so a screen reader hears the
	// flip. Empty, it takes no space on the meta line.
	return (
		<output aria-live="polite" className="inline-flex empty:hidden">
			{chip}
		</output>
	)
}

/**
 * The status and owner pills: the shared dropdown pills on the identity's meta
 * line. A host that draws them elsewhere turns them off with `showPills`.
 */
export function ObjectDetailPills({
	object,
	statuses,
	members,
	workspaceId,
	creditsState,
	onStatusChange,
	onDriverChange,
	workStateChip,
}: {
	object: ObjectResponse
	statuses: string[]
	members: MemberResponse[]
	workspaceId: string
	creditsState?: 'empty' | 'ok' | 'unknown'
	onStatusChange: (status: string) => void
	onDriverChange: (driver: string | null) => void
	/** The work state chip of the shared object page, drawn after the session chip. */
	workStateChip?: ReactNode
}) {
	return (
		<>
			{statuses.length > 0 ? (
				<StatusSelect
					current={object.status}
					options={statuses}
					onChange={onStatusChange}
					variant="chip"
					heroAnchor
				/>
			) : (
				object.status && <StatusPill status={object.status} />
			)}
			{creditsState === 'empty' && <PausedNoCreditsChip workspaceId={workspaceId} />}
			<SessionStateChip object={object} workspaceId={workspaceId} />
			{workStateChip}
			<OwnerSelect
				members={members}
				currentOwnerId={object.driver ?? null}
				onChange={onDriverChange}
				variant="chip"
			/>
		</>
	)
}

export function ObjectDetailIdentity({
	object,
	statuses,
	members,
	workspaceId,
	creditsState,
	onStatusChange,
	onDriverChange,
	onTitleChange,
	showPills = true,
	metaEnd,
	workStateChip,
	wrapMeta = false,
}: {
	/** The work state chip of the shared object page (after the Status pill and session chip). */
	workStateChip?: ReactNode
	/** The shared object page puts this line in a column that sits beside the Details panel. On, the
	 *  pills wrap inside that column at every width instead of running under the panel. */
	wrapMeta?: boolean
	/** Turns the status and owner pills off on the meta line, for a host that draws them itself. */
	showPills?: boolean
	/** Sits after the pills on the meta line (the page puts the quiet Origin text here). It drops
	 *  to its own line when the row has no room. */
	metaEnd?: ReactNode
	object: ObjectResponse
	statuses: string[]
	members: MemberResponse[]
	/** Workspace ID the D6 credits chip links back to for the billing anchor. */
	workspaceId: string
	/** D6: when `'empty'`, renders the amber `⏸ PAUSED · UPGRADE` chip
	 *  immediately after the status chip. Any other value renders nothing. */
	creditsState?: 'empty' | 'ok' | 'unknown'
	onStatusChange: (status: string) => void
	onDriverChange: (driver: string | null) => void
	/** Wire this to make the title editable in place. Omitted by read-only
	 *  hosts (the MCP-app embed), which keeps the plain heading. */
	// May return a promise. If it rejects, the field is reopened with the
	// user's draft intact rather than silently reverting to the old title.
	onTitleChange?: (title: string) => unknown
}) {
	const { t } = useTranslation('objects')
	const Icon = typeIcons[object.type]
	const typeColor = getTypeColor(object.type)

	return (
		<div>
			<EditableTitle
				value={object.title}
				entityId={object.id}
				onChange={onTitleChange}
				ariaLabel={t('detail.header.itemTitle')}
				className="text-[clamp(24px,3vw,30px)]"
			/>

			{/* One meta line under the title: star, type, status, owner, then origin. The first
			    four stay together and wrap only on a phone; origin drops below them when the row
			    is full. */}
			<div
				data-object-meta={wrapMeta ? '' : undefined}
				className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-muted-foreground"
			>
				<div
					className={cn(
						'flex flex-wrap items-center gap-2',
						wrapMeta ? 'min-w-0 max-w-full' : 'sm:flex-nowrap sm:shrink-0',
					)}
				>
					{/* SPEC §D5: the star leads the meta row. The -3px lines its 14px glyph up
					    with the title's left edge. */}
					<span className="-ml-[3px] inline-flex">
						<DetailMetaStar objectId={object.id} />
					</span>
					{/* The type's glyph (mockup 1058 `odTypeIcon`) — a 13px stroke in the type's
					    own colour, not a filled tile. */}
					{Icon && (
						<Icon aria-hidden="true" className={cn('size-[13px] shrink-0', typeColor.text)} />
					)}
					<span>{typeLabel(object.type)}</span>
					{showPills && (
						<ObjectDetailPills
							object={object}
							statuses={statuses}
							members={members}
							workspaceId={workspaceId}
							creditsState={creditsState}
							onStatusChange={onStatusChange}
							onDriverChange={onDriverChange}
							workStateChip={workStateChip}
						/>
					)}
				</div>
				{metaEnd}
			</div>
		</div>
	)
}
