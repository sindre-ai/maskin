import { ActivityComment } from '@/components/activity/activity-comment'
import { computeUnreadEventIds } from '@/components/activity/object-activity'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { EmptyState } from '@/components/shared/empty-state'
import { LastOutputBox } from '@/components/shared/last-output-box'
import { ObjectReference } from '@/components/shared/object-reference'
import { RelativeTime } from '@/components/shared/relative-time'
import { COMPACT_CAPTURE_DELAY_MS, reportRouteError } from '@/components/shared/route-error'
import {
	DecidedFold,
	findDecisionAnswer,
	isDecidedFoldEligible,
} from '@/components/timeline/decided-fold'
import { NewDivider } from '@/components/timeline/new-divider'
import { PhaseDivider } from '@/components/timeline/phase-divider'
import { type LifecyclePhase, phaseForStatus } from '@/components/timeline/phase-map'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useActors } from '@/hooks/use-actors'
import { useDuration } from '@/hooks/use-duration'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useObjectSessionActivity } from '@/hooks/use-object-session-activity'
import { useObjectGraph } from '@/hooks/use-objects'
import { useOriginDeepLinkScroll } from '@/hooks/use-origin-deep-link-scroll'
import { useSession } from '@/hooks/use-sessions'
import { useMarkRead } from '@/hooks/use-subscriptions'
import { trackMarkReadClicked } from '@/lib/analytics'
import { ApiError } from '@/lib/api'
import type { ActorListItem, EventResponse, GraphFileSummary, ObjectResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { hasDecision } from '@/lib/comment-decision'
import { relationshipTypeLabel } from '@/lib/constants'
import { formatDurationCoarse } from '@/lib/format-duration'
import { formatEventDescription } from '@/lib/format-event-description'
import i18n from '@/lib/i18n'
import { statusPhrase } from '@/lib/items-filter-bar'
import {
	type SessionTimelineRow,
	sessionActivityToRows,
	sessionEventToRow,
} from '@/lib/session-timeline-rows'
import { uiLocale } from '@/lib/ui-language'
import { useWorkspace } from '@/lib/workspace-context'
import { OBJECT_DIFF_FIELDS, findChange, getChangesFromEventData } from '@maskin/shared'
import { Link } from '@tanstack/react-router'
import {
	AlertCircle,
	ArrowDown,
	CheckCircle2,
	ChevronDown,
	File as FileIcon,
	Play,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

/** Above this many entries in a tab, the count pill renders as `{cutoff}+`.
 *  Kept just below the graph endpoint's 100-event page limit so a full page
 *  reads as an overflow indicator rather than an exact tally. */
const TAB_COUNT_CUTOFF = 99

/** Three placeholder rows (avatar + two lines) on the 1.4s activity pulse; no spinner. */
function ActivitySkeleton() {
	return (
		<div className="space-y-4">
			{[0, 1, 2].map((i) => (
				<div key={i} className="flex items-start gap-3">
					<div className="size-6 shrink-0 animate-pulse-fast rounded-full bg-muted" />
					<div className="flex-1 space-y-2">
						<div className="h-3 w-1/3 animate-pulse-fast rounded bg-muted" />
						<div className="h-3 w-2/3 animate-pulse-fast rounded bg-muted" />
					</div>
				</div>
			))}
		</div>
	)
}

function formatTabCount(value: number): string {
	if (value > TAB_COUNT_CUTOFF) return `${TAB_COUNT_CUTOFF}+`
	return String(value)
}

/**
 * One row of the merged activity stream (mockup 1176–1355). Comments and events
 * live in the same chronological spine — the mockup has a single Activity
 * stream, not the Activity/Timeline split this surface used to carry.
 */
type TimelineEntry =
	| SessionTimelineRow
	| {
			kind: 'comment'
			key: string
			time: string | null
			event: EventResponse
	  }
	| {
			kind: 'event'
			key: string
			time: string | null
			actorId: string | null
			text: string
			chipLabel: string
			chipTone: ChipTone
			/** The raw event action (`updated`, `created`, a `session_*`, `link`).
			 *  Identifies "same event type" for the same-actor fold. */
			eventType: string
			isStatusChange: boolean
			/** Edge rows read `<when> <verb> <object chip>` with a square node —
			 *  the mockup's `tl.isRel` (1258–1272), not a sentence. */
			isRelationship: boolean
			newStatus: string | null
			prevStatus: string | null
			reference?: {
				verb: string
				objectId: string
				object?: ObjectResponse
				/** A file endpoint from the graph. Rendered as a file chip that
				 *  links to the file viewer, matching the right-sidebar reading —
				 *  files aren't objects, so ObjectReference (which useObjects the id)
				 *  would 404 the file and render as "deleted object". */
				file?: GraphFileSummary
				/** A session endpoint (e.g. `produced_by`). Sessions aren't objects either,
				 *  so it gets its own chip that names the agent instead of a placeholder
				 *  object whose status would read "unknown". */
				sessionId?: string
			}
	  }

/** `JUN 8 → 2H` — the span a fold covers, read off its first and last row. */
function foldRange(rows: TimelineEntry[]): string | null {
	const times = rows.map((row) => row.time).filter((t): t is string => !!t)
	if (times.length < 2) return null
	const oldest = times[times.length - 1]
	const newest = times[0]
	if (!oldest || !newest) return null
	const fmt = (value: string) =>
		new Date(value).toLocaleDateString(uiLocale(), { month: 'short', day: 'numeric' })
	return `${fmt(oldest)} → ${fmt(newest)}`
}

/** A collapsed run of low-signal rows (mockup 1205–1219). */
interface TimelineFold {
	kind: 'fold'
	key: string
	rows: TimelineEntry[]
}

type StreamRow = TimelineEntry | TimelineFold

/** A same-actor + same-event-type run this long collapses behind one pill. */
const FOLD_MIN_RUN = 2

/**
 * Two event rows that read as the same actor doing the same thing. Repetition
 * this tight — "Chief of Staff updated loop" back-to-back — is what the fold
 * targets, and also what defines a run's boundary: a row that breaks this
 * predicate ends the current run and starts a fresh one.
 */
function isSameActorSameType(a: TimelineEntry, b: TimelineEntry): boolean {
	return (
		a.kind === 'event' &&
		b.kind === 'event' &&
		a.actorId !== null &&
		a.actorId === b.actorId &&
		a.eventType === b.eventType
	)
}

/**
 * Collapse consecutive runs of routine machine chatter — plain updates, session
 * rows, link rows — into a single fold. Comments and status changes are the
 * spine of the story and are never folded, so the unread divider's target and
 * every phase boundary stay reachable. A run is one same-actor + same-event-type
 * stretch and folds at two rows; a row that changes actor or action ends the
 * run, so the loop's `created` event never folds into a stretch of `updated`
 * rows by the same actor.
 */
function foldRuns(entries: TimelineEntry[]): StreamRow[] {
	const out: StreamRow[] = []
	let run: TimelineEntry[] = []
	const flush = () => {
		if (run.length === 0) return
		if (run.length >= FOLD_MIN_RUN) {
			out.push({ kind: 'fold', key: `fold-${run[0]?.key}`, rows: run })
		} else {
			out.push(...run)
		}
		run = []
	}
	for (const entry of entries) {
		if (entry.kind === 'event' && !entry.isStatusChange) {
			const head = run[0]
			if (head && !isSameActorSameType(head, entry)) flush()
			run.push(entry)
		} else {
			flush()
			out.push(entry)
		}
	}
	flush()
	return out
}

type ChipTone = 'status' | 'session' | 'link' | 'update' | 'created' | 'signal'

/**
 * Chip-row filters, mockup 1145–1152. `decisions` is the subset of comments
 * that carry a decision — an ask with options, or one already answered; the
 * mockup's `cnt.decisions`. `changes` is everything that is not a comment.
 */
type StreamFilter = 'all' | 'comments' | 'decisions' | 'changes'

const FILTERS: Array<{ id: StreamFilter }> = [
	{ id: 'all' },
	{ id: 'comments' },
	{ id: 'decisions' },
	{ id: 'changes' },
]

/**
 * The mockup's `cnt.decisions` — a comment that asked the reader to choose.
 * Carrying a decision block is what makes a comment a decision; a plain
 * comment, however important, is not one.
 */
function isDecisionComment(event: EventResponse): boolean {
	return hasDecision(event)
}

// Past-participle inverses for inbound relationships (matches
// activity/relationship-node.tsx's INBOUND_VERB).
const INBOUND_VERB_TYPES = new Set([
	'informs',
	'breaks_into',
	'blocks',
	'relates_to',
	'duplicates',
	'attached',
])

function relationshipVerb(type: string, direction: 'outbound' | 'inbound'): string {
	if (direction === 'outbound') return relationshipTypeLabel(type)
	if (INBOUND_VERB_TYPES.has(type)) return i18n.t(`objects:related.inbound.${type}`)
	return `← ${relationshipTypeLabel(type)}`
}

const OBJECT_ENTITY_TYPES = new Set(['bet', 'task', 'insight', 'knowledge'])

const CHIP_TONE_CLASSES: Record<ChipTone, string> = {
	status: 'border-border bg-background text-secondary-foreground',
	session: 'border-border bg-background text-secondary-foreground',
	link: 'border-border bg-background text-muted-foreground',
	update: 'border-border bg-background text-muted-foreground',
	created: 'border-border bg-background text-muted-foreground',
	signal: 'border-transparent bg-destructive/10 text-destructive',
}

const DOT_TONE_CLASSES: Record<ChipTone, string> = {
	status: 'border-border-strong',
	session: 'border-border-strong',
	link: 'border-border-strong',
	update: 'border-border-strong',
	created: 'border-border-strong',
	signal: 'border-destructive',
}

function eventChip(event: EventResponse): { label: string; tone: ChipTone } {
	const { action } = event
	const chip = (key: string) => i18n.t(`objects:related.timeline.chip.${key}`)
	if (action === 'status_changed') return { label: chip('status'), tone: 'status' }
	if (action.startsWith('session_')) {
		const failed = action === 'session_failed' || action === 'session_timeout'
		return { label: chip('session'), tone: failed ? 'signal' : 'session' }
	}
	if (action === 'trigger_fired') return { label: chip('trigger'), tone: 'session' }
	if (action === 'created') return { label: chip('created'), tone: 'created' }
	if (action === 'deleted') return { label: chip('deleted'), tone: 'signal' }
	if (action === 'verified' || action === 'unverified')
		return { label: chip('verified'), tone: 'update' }
	return { label: chip('update'), tone: 'update' }
}

/**
 * Emit the object reference slot for an event when the row points at a
 * different object than the one this page is about — otherwise the reference
 * card would duplicate the page's own header.
 */
function eventReference(
	event: EventResponse,
	pageObjectId: string,
): { verb: string; objectId: string } | undefined {
	if (!OBJECT_ENTITY_TYPES.has(event.entityType)) return undefined
	if (event.entityId === pageObjectId) return undefined
	const verb = i18n.t(
		event.action === 'deleted'
			? 'objects:related.timeline.verbFrom'
			: 'objects:related.timeline.verbOn',
	)
	return { verb, objectId: event.entityId }
}

function newStatusOf(event: EventResponse): string | null {
	const changes = getChangesFromEventData(event.data, OBJECT_DIFF_FIELDS)
	const value = findChange(changes, 'status')?.new
	return typeof value === 'string' ? value : null
}

/** The status the object moved AWAY from — i.e. the one everything older than
 *  this event sat in. Drives the phase divider below the change. */
function prevStatusOf(event: EventResponse): string | null {
	const changes = getChangesFromEventData(event.data, OBJECT_DIFF_FIELDS)
	const value = findChange(changes, 'status')?.old
	return typeof value === 'string' ? value : null
}

/**
 * Optional variant carrying the D8 delta of the Loops v4 UX/UI polish bet
 * (bet/d166-loops-v4-polish). When set, the unread divider re-skins to
 * `NEW · {n} unread` in red, rows the current viewer has already read carry
 * opacity-75, the boundary announces itself to screen readers on mount, an
 * EARLIER divider marks the current-window boundary in the stream, and
 * Mark read fires the `mark_read_clicked` PostHog event with
 * `{loop_id, unread_count}`. Passed by
 * the loop detail page (`_authed/$workspaceId/loops/$loopId.tsx`). Absent → the
 * pre-bet divider ships as before, so Objects (the other consumer of this component) is
 * completely untouched.
 */
export interface LoopUnreadOptions {
	/** Emitted on the analytics payload for `mark_read_clicked` — matches
	 *  the SPEC's verbatim `{loopId, unreadCount}` contract. */
	loopId: string
}

/** How old an entry must be to sit under the `EARLIER` divider — the SPEC's
 *  "current window" isn't machine-defined, so the frontend fixes it to seven
 *  days. Everything within a week reads as "current", everything older falls
 *  under `EARLIER`. Kept as a top-level constant so a single change moves the
 *  boundary for both the divider and its tests. */
const EARLIER_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export function TimelineTab({
	object,
	loopUnread,
	additionalEvents,
	focusCommentId,
}: {
	object: ObjectResponse
	loopUnread?: LoopUnreadOptions
	/** Event id from `?comment=`: scroll to that comment (or reply) and highlight it. */
	focusCommentId?: number
	/** Extra events to merge into the stream — used by the loop detail page to
	 * fold in agent-work events (session lifecycle, trigger fires) that don't
	 * carry `entityId = object.id` and so aren't returned by the object graph.
	 * Deduped against the graph events by event id. */
	additionalEvents?: EventResponse[]
}) {
	const { t } = useTranslation('objects')
	const { workspaceId } = useWorkspace()
	const {
		data: graph,
		isLoading: isGraphLoading,
		isError: isGraphError,
		error: graphError,
		refetch: refetchGraph,
	} = useObjectGraph(workspaceId, object.id)
	// The card below replaces QueryStateError, so it reports the way RouteError's compact
	// variant does: after the same delay, and not at all if a refetch resolves it first.
	const graphFailed = isGraphError && !graph
	useEffect(() => {
		if (!graphFailed || !graphError) return
		const timer = window.setTimeout(() => reportRouteError(graphError), COMPACT_CAPTURE_DELAY_MS)
		return () => window.clearTimeout(timer)
	}, [graphFailed, graphError])
	const graphNetworkError = graphError instanceof ApiError && graphError.code === 'NETWORK_ERROR'
	const events = useMemo(() => {
		const base = graph?.events ?? []
		if (!additionalEvents || additionalEvents.length === 0) return base
		const seen = new Set(base.map((e) => e.id))
		const extra = additionalEvents.filter((e) => !seen.has(e.id))
		return extra.length === 0 ? base : [...base, ...extra]
	}, [graph?.events, additionalEvents])
	const relationships = graph?.relationships
	const connectedObjects = graph?.connected_objects

	// The one read of the work-state flag for the timeline. Off: the rows below are built exactly
	// as before and the session-activity request is never made.
	const structuredRows = useFeatureFlag('work-state-roll-up')
	const { data: sessionActivity } = useObjectSessionActivity(workspaceId, object.id, {
		enabled: structuredRows,
	})

	const { data: actors } = useActors(workspaceId)
	const actorsById = useMemo(() => {
		const map = new Map<string, ActorListItem>()
		for (const actor of actors ?? []) map.set(actor.id, actor)
		return map
	}, [actors])

	const objectsById = useMemo(() => {
		const map = new Map<string, ObjectResponse>()
		for (const obj of connectedObjects ?? []) map.set(obj.id, obj)
		return map
	}, [connectedObjects])

	// Files attached to this object (via `attached` relationships whose endpoint
	// resolves to a file, or referenced from comment `attachmentFileIds`) come
	// back on the graph payload as `files[]` — the same source of truth the
	// Related tab and right sidebar read from. Indexed here so a relationship
	// row whose endpoint is a file renders as the actual file instead of falling
	// through to ObjectReference and reading back as "deleted object".
	const filesById = useMemo(() => {
		const map = new Map<string, GraphFileSummary>()
		for (const f of graph?.files ?? []) map.set(f.id, f)
		return map
	}, [graph?.files])

	// Replies are bucketed under their parent comment so threads stay intact
	// inside the single stream. Events arrive newest-first, but a thread reads
	// top-down, so replies are bucketed oldest-first (parents stay newest-first).
	const repliesByParent = useMemo(() => {
		const replies = new Map<number, EventResponse[]>()
		for (const event of [...(events ?? [])].reverse()) {
			if (event.action !== 'commented') continue
			const parentId = event.data?.parentEventId as number | undefined
			if (!parentId) continue
			const existing = replies.get(parentId) ?? []
			existing.push(event)
			replies.set(parentId, existing)
		}
		return replies
	}, [events])

	const entries = useMemo(() => {
		const rows: TimelineEntry[] = []

		for (const event of events ?? []) {
			if (structuredRows && event.entityType === 'session') {
				// A session event with no object of its own (a flow page folds these in): the
				// agent and a Session chip. Starts and other session events are not rows.
				const sessionRow = sessionEventToRow(event)
				if (sessionRow) rows.push(sessionRow)
				continue
			}
			if (event.action === 'commented') {
				// Replies render inside their parent's row, never as their own entry.
				if (event.data?.parentEventId) continue
				rows.push({ kind: 'comment', key: `comment-${event.id}`, time: event.createdAt, event })
				continue
			}

			const chip = eventChip(event)
			const reference = eventReference(event, object.id)
			rows.push({
				kind: 'event',
				key: `event-${event.id}`,
				time: event.createdAt,
				actorId: event.actorId,
				text: formatEventDescription(event, { actorsById }),
				chipLabel: chip.label,
				chipTone: chip.tone,
				eventType: event.action,
				isStatusChange: event.action === 'status_changed',
				isRelationship: false,
				newStatus: event.action === 'status_changed' ? newStatusOf(event) : null,
				prevStatus: event.action === 'status_changed' ? prevStatusOf(event) : null,
				reference: reference
					? { ...reference, object: objectsById.get(reference.objectId) }
					: undefined,
			})
		}

		for (const rel of relationships ?? []) {
			const direction: 'outbound' | 'inbound' = rel.sourceId === object.id ? 'outbound' : 'inbound'
			const linkedId = direction === 'outbound' ? rel.targetId : rel.sourceId
			const linkedTitle = direction === 'outbound' ? rel.targetTitle : rel.sourceTitle
			const file = filesById.get(linkedId)
			const linkedType = direction === 'outbound' ? rel.targetType : rel.sourceType
			rows.push({
				kind: 'event',
				key: `rel-${rel.id}`,
				time: rel.createdAt,
				actorId: rel.createdBy,
				text: t('related.timeline.linkedThis'),
				chipLabel: 'Link',
				chipTone: 'link',
				eventType: 'link',
				isStatusChange: false,
				isRelationship: true,
				newStatus: null,
				prevStatus: null,
				reference: {
					verb: relationshipVerb(rel.type, direction),
					objectId: linkedId,
					file,
					sessionId: linkedType === 'session' ? linkedId : undefined,
					// Skip the object branch for file endpoints — the graph returns
					// files under `files[]`, not `connected_objects`, and ObjectReference
					// would useObject(linkedId) and 404 → "deleted object".
					object: file
						? undefined
						: (objectsById.get(linkedId) ??
							(linkedTitle
								? ({
										id: linkedId,
										workspaceId,
										type: direction === 'outbound' ? rel.targetType : rel.sourceType,
										title: linkedTitle,
										content: null,
										status: 'unknown',
										metadata: null,
										driver: null,
										activeSessionId: null,
										createdBy: '',
										createdAt: null,
										updatedAt: null,
									} satisfies ObjectResponse)
								: undefined)),
				},
			})
		}

		if (structuredRows) rows.push(...sessionActivityToRows(sessionActivity?.sessions ?? []))

		// Newest first — mirrors both /api/objects/:id/graph's event order and
		// the prototype's descending spine.
		rows.sort((a, b) => (b.time ?? '').localeCompare(a.time ?? ''))
		return rows
	}, [
		events,
		relationships,
		actorsById,
		objectsById,
		filesById,
		object.id,
		workspaceId,
		structuredRows,
		sessionActivity,
		t,
	])

	const counts = useMemo(() => {
		let comments = 0
		let decisions = 0
		for (const entry of entries) {
			if (entry.kind !== 'comment') continue
			comments++
			if (isDecisionComment(entry.event)) decisions++
		}
		return { all: entries.length, comments, decisions, changes: entries.length - comments }
	}, [entries])

	const [filter, setFilter] = useState<StreamFilter>('all')
	const visible = useMemo(() => {
		if (filter === 'all') return entries
		return entries.filter((entry) => {
			if (filter === 'comments') return entry.kind === 'comment'
			if (filter === 'decisions') return entry.kind === 'comment' && isDecisionComment(entry.event)
			return entry.kind !== 'comment'
		})
	}, [filter, entries])

	// Unread = the most recent `unread_count` comment events (mirrors the
	// server high-water mark). The NEW divider sits directly above the oldest
	// unread comment in the descending stream.
	const unreadCount = object.unread_count ?? 0
	const unreadEventIds = useMemo(
		() => computeUnreadEventIds(events, unreadCount),
		[events, unreadCount],
	)
	const [unreadDismissed, setUnreadDismissed] = useState(false)
	// High-water mark for mark-read: the newest comment event in the stream,
	// matching the server's tracking (see `object-activity.tsx`).
	const latestCommentEventId = useMemo(() => {
		let max = 0
		for (const e of events ?? []) {
			if (e.action === 'commented' && e.id > max) max = e.id
		}
		return max
	}, [events])
	const markRead = useMarkRead(workspaceId)
	// Dismissing the divider is a local, immediate affordance; the mutation is
	// what actually clears the badge and the For You feed. Without it the
	// divider would reappear on the next mount.
	const handleMarkRead = useCallback(() => {
		setUnreadDismissed(true)
		if (latestCommentEventId <= 0) return
		// D8 ship metric — fires once per Mark read click, only in the polish
		// variant. `unreadCount` reads the exact number the divider is showing
		// at click time, matching the `NEW · {n} unread` label the user sees.
		// Emit BEFORE the mutate so a late failure that rolls the dismiss back
		// still has a click recorded — the metric is "did the admin engage
		// with the boundary", not "did the server successfully persist it".
		if (loopUnread) {
			trackMarkReadClicked({
				loop_id: loopUnread.loopId,
				unread_count: unreadCount,
			})
		}
		markRead.mutate(
			{ entityType: 'object', entityId: object.id, lastEventId: latestCommentEventId },
			{
				onError: () => {
					setUnreadDismissed(false)
					toast.error(t('related.timeline.markReadFailed'))
				},
			},
		)
	}, [markRead, object.id, latestCommentEventId, loopUnread, unreadCount, t])
	const firstUnreadId = useMemo(() => {
		if (unreadEventIds.size === 0) return null
		let min: number | null = null
		for (const entry of entries) {
			if (entry.kind !== 'comment') continue
			if (!unreadEventIds.has(entry.event.id)) continue
			if (min === null || entry.event.id < min) min = entry.event.id
		}
		return min
	}, [unreadEventIds, entries])
	const showUnreadDivider = !unreadDismissed && firstUnreadId !== null

	// D8 EARLIER divider anchor — the key of the newest entry that sits
	// outside the "current window" (older than seven days from render time).
	// Fixed at first render so the boundary stays put as time passes across
	// this session — a moving line would re-position mid-scroll. Falsy when
	// nothing in the stream is old enough; the divider then simply doesn't
	// render. Only computed when the polish variant is on; every other
	// consumer of TimelineTab reads null and pays no cost.
	const earlierAnchorKey = useMemo(() => {
		if (!loopUnread) return null
		const threshold = Date.now() - EARLIER_WINDOW_MS
		for (const entry of entries) {
			if (!entry.time) continue
			const ts = Date.parse(entry.time)
			if (Number.isNaN(ts)) continue
			if (ts < threshold) return entry.key
		}
		return null
	}, [loopUnread, entries])

	// Rows mount once the graph resolves, so `events` is the trigger that
	// re-runs the jump when a cold load lands on `?comment=`.
	const jumpAnnouncement = useOriginDeepLinkScroll({
		messageId: focusCommentId ?? null,
		dataTrigger: events,
		kind: 'comment',
	})

	const containerRef = useRef<HTMLDivElement>(null)
	const [jumpTick, setJumpTick] = useState(0)
	useEffect(() => {
		if (jumpTick === 0 || firstUnreadId === null) return
		const el = containerRef.current?.querySelector(`#comment-${firstUnreadId}`)
		el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
	}, [jumpTick, firstUnreadId])

	// Walk the descending stream and group entries into lifecycle-phase runs
	// (SHAPING / BUILT / SHIPPED / WRAPPED UP). A status change only opens a new
	// run when the phase actually flips — back-to-back moves within one phase
	// (e.g. define → shaped, both SHAPING) fall through into the same group,
	// per D10. Static phase pills sit above each group.
	const lifecycleGroups = useMemo(() => {
		type Group = { phase: LifecyclePhase; key: string; rows: TimelineEntry[] }
		const initial: Group = {
			phase: phaseForStatus(object.status),
			key: `phase-top-${object.status}`,
			rows: [],
		}
		const out: Group[] = [initial]
		for (const entry of visible) {
			out[out.length - 1]?.rows.push(entry)
			if (entry.kind !== 'event' || !entry.isStatusChange || !entry.prevStatus) continue
			const prevPhase = phaseForStatus(entry.prevStatus)
			if (prevPhase !== out[out.length - 1]?.phase) {
				out.push({ phase: prevPhase, key: `phase-${entry.key}`, rows: [] })
			}
		}
		return out.filter((group) => group.rows.length > 0)
	}, [visible, object.status])

	const showPhases = filter === 'all' && lifecycleGroups.length > 1

	// Expanded folds, keyed by the fold's first row. Transient — a fold is a
	// reading affordance, not view state worth persisting.
	const [expandedFolds, setExpandedFolds] = useState<ReadonlySet<string>>(new Set())
	const toggleFold = (key: string) => {
		setExpandedFolds((prev) => {
			const next = new Set(prev)
			if (next.has(key)) next.delete(key)
			else next.add(key)
			return next
		})
	}

	const renderEntry = (entry: TimelineEntry) => {
		const unreadHere =
			showUnreadDivider && entry.kind === 'comment' && entry.event.id === firstUnreadId
		const unreadDivider = unreadHere ? (
			loopUnread ? (
				<PolishUnreadDivider count={unreadCount} onMarkRead={handleMarkRead} />
			) : (
				<NewDivider count={unreadCount} onMarkRead={handleMarkRead} />
			)
		) : null
		// EARLIER divider — polish variant only.
		const earlierDivider = loopUnread && entry.key === earlierAnchorKey ? <EarlierDivider /> : null
		// D8 (loops v4 polish path): dim entries the current viewer has already
		// read. Per-viewer via `unreadEventIds`.
		const dimAsRead =
			!!loopUnread && entry.kind === 'comment' && !unreadEventIds.has(entry.event.id)
		return (
			<li key={entry.key} className="list-none">
				{unreadDivider}
				{earlierDivider}
				<div className={cn(dimAsRead && 'opacity-75')}>
					{entry.kind === 'comment' ? (
						(() => {
							const replies = repliesByParent.get(entry.event.id) ?? []
							const answer = findDecisionAnswer(entry.event, replies)
							// D9 decided-fold applies only in the default (Object detail)
							// path — the loops v4 polish variant keeps the full ActivityComment card.
							const foldedAnswer =
								!loopUnread && answer !== null && isDecidedFoldEligible(entry.event, replies)
									? answer
									: null
							return foldedAnswer ? (
								<DecidedFold
									event={entry.event}
									replies={replies}
									answer={foldedAnswer}
									workspaceId={workspaceId}
									objectId={object.id}
									isUnread={unreadEventIds.has(entry.event.id)}
									focusEventId={focusCommentId}
								/>
							) : (
								<ActivityComment
									event={entry.event}
									replies={replies}
									workspaceId={workspaceId}
									objectId={object.id}
									isUnread={unreadEventIds.has(entry.event.id)}
									variant="plain"
									collapsibleReplies
									focusEventId={focusCommentId}
								/>
							)
						})()
					) : entry.kind === 'session' ? (
						<SessionRow entry={entry} actorsById={actorsById} workspaceId={workspaceId} />
					) : (
						<EventRow entry={entry} actorsById={actorsById} workspaceId={workspaceId} />
					)}
				</div>
			</li>
		)
	}

	const renderRow = (row: StreamRow) => {
		if (row.kind !== 'fold') return renderEntry(row)
		const open = expandedFolds.has(row.key)
		return (
			<li key={row.key} className="list-none">
				<div className="relative py-[2px] pl-9">
					<span
						aria-hidden="true"
						className="absolute left-[11px] top-[9px] size-[7px] rounded-full bg-border"
					/>
					<button
						type="button"
						aria-expanded={open}
						onClick={() => toggleFold(row.key)}
						className="inline-flex h-6 items-center gap-2 rounded-full border border-dashed border-border px-[11px] transition-colors hover:border-border-strong hover:bg-muted/40"
					>
						<span className="text-[11.5px] font-semibold text-muted-foreground">
							{open
								? t('related.timeline.hideUpdates', { count: row.rows.length })
								: t('related.timeline.agentUpdates', { count: row.rows.length })}
						</span>
						{/* The span the fold covers, oldest → newest (mockup 1211). */}
						{!open && foldRange(row.rows) && (
							<span className="text-[10px] text-border-strong">{foldRange(row.rows)}</span>
						)}
						<ChevronDown
							size={10}
							aria-hidden="true"
							className={cn('text-muted-foreground transition-transform', open && 'rotate-180')}
						/>
					</button>
				</div>
				{open && <ol className="m-0 list-none p-0">{row.rows.map(renderEntry)}</ol>}
			</li>
		)
	}

	// Loading → error → empty. "No activity yet." is a claim about the object,
	// so it may only be made once the graph has resolved — a pending or failed
	// fetch has the same empty `events` array and must not read as one.
	if (isGraphLoading) {
		return (
			<div className="w-full min-w-0 pt-2.5">
				<ActivitySkeleton />
			</div>
		)
	}

	return (
		<div className="w-full min-w-0">
			<output className="sr-only">{jumpAnnouncement}</output>
			{/*
			 * D8 a11y — a stable, visually-hidden `role="status"` region above
			 * the stream. Screen readers announce its text as soon as the
			 * TimelineTab mounts (`aria-live="polite"`), so a loop-detail
			 * visitor with unread activity hears "N unread activity items"
			 * without any interaction. Only rendered under the polish variant;
			 * text is empty when there is nothing unread, so a fully-read
			 * timeline stays silent. Same live-region-outside-the-content
			 * pattern the SPEC pins for the D3 AskBanner (a stable
			 * aria-live host that lives above the strip; content swaps in
			 * and out of it, not the other way around).
			 */}
			{loopUnread && (
				<output className="sr-only" aria-live="polite" aria-atomic="true">
					{showUnreadDivider ? t('related.timeline.unreadActivity', { count: unreadCount }) : ''}
				</output>
			)}
			<div className="flex flex-wrap items-center gap-1.5 pb-2 pt-2.5">
				{FILTERS.map((f) => {
					const active = filter === f.id
					const rawCount = counts[f.id]
					const display = formatTabCount(rawCount)
					return (
						<button
							key={f.id}
							type="button"
							aria-pressed={active}
							aria-label={t('related.timeline.filterAria', {
								label: t(`related.timeline.filter.${f.id}`),
								count: rawCount,
							})}
							onClick={() => setFilter(f.id)}
							className={cn(
								'inline-flex h-[26px] items-center gap-1.5 rounded-full border border-border px-[11px] text-[11.5px] font-semibold transition-colors',
								active
									? 'bg-primary text-primary-foreground'
									: 'text-muted-foreground hover:border-border-hover hover:text-foreground',
							)}
						>
							{t(`related.timeline.filter.${f.id}`)}
							<span
								aria-hidden="true"
								className={cn(
									'text-[10.5px] font-semibold tabular-nums',
									active
										? 'text-primary-foreground/50'
										: // Zero counts stay visible but recede — the row's presence is itself
											// the affordance, per SPEC.
											rawCount === 0
											? 'text-border-strong opacity-70'
											: 'text-border-strong',
								)}
							>
								{display}
							</span>
						</button>
					)
				})}
				{firstUnreadId !== null && (
					<button
						type="button"
						onClick={() => {
							setFilter('all')
							setJumpTick((tick) => tick + 1)
						}}
						className="ml-auto inline-flex h-[26px] items-center gap-1.5 rounded-full bg-brand-subtle px-[11px] text-[11.5px] font-bold text-brand-subtle-foreground transition-colors hover:bg-brand/20"
					>
						{t('related.timeline.newUpdates', { count: unreadCount })}
						<ArrowDown size={12} aria-hidden="true" />
					</button>
				)}
			</div>

			{isGraphError && !graph ? (
				// Failed with nothing cached: the filter row above stays, and the
				// composer lives outside this tab (object-detail-shell), so only the
				// list area carries the error.
				<EmptyState
					title={t('related.timeline.loadFailedTitle')}
					description={
						graphNetworkError
							? t('related.timeline.networkDropped')
							: t('related.timeline.serverError')
					}
					className="py-8"
					action={
						<Button variant="outline" size="sm" onClick={() => refetchGraph()}>
							{t('shared:action.retry')}
						</Button>
					}
				/>
			) : visible.length === 0 ? (
				<div className="flex flex-col items-center gap-2.5 px-3 py-8 text-center">
					<p className="text-[12.5px] text-muted-foreground">
						{filter === 'all'
							? t('related.timeline.noActivity')
							: t('related.timeline.nothingInView')}
					</p>
					{filter !== 'all' && (
						<Button variant="outline" size="sm" onClick={() => setFilter('all')}>
							{t('related.timeline.showAll')}
						</Button>
					)}
				</div>
			) : (
				<div ref={containerRef} className="relative pt-2">
					<span aria-hidden="true" className="absolute bottom-3 left-[14px] top-3 w-0.5 bg-muted" />
					{showPhases ? (
						lifecycleGroups.map((group) => (
							<div key={group.key}>
								<PhaseDivider phase={group.phase} />
								<ol className="m-0 list-none p-0">{foldRuns(group.rows).map(renderRow)}</ol>
							</div>
						))
					) : (
						<ol className="m-0 list-none p-0">{foldRuns(visible).map(renderRow)}</ol>
					)}
				</div>
			)}
		</div>
	)
}

/**
 * D8 unread divider for the loops v4 polish path (bet/d166-loops-v4-polish).
 * SPEC copy: `NEW · {n} unread` (red). CTA verbatim: `Mark read`. Only
 * rendered when the loops v4 polish variant is enabled; the default Object
 * detail timeline uses the shared `<NewDivider>` from
 * `@/components/timeline/new-divider` instead.
 */
function PolishUnreadDivider({ count, onMarkRead }: { count: number; onMarkRead: () => void }) {
	const { t } = useTranslation('objects')
	return (
		<div className="relative z-[3] flex items-center gap-2.5 pb-1.5 pt-2">
			<span aria-hidden="true" className="h-px flex-1 bg-destructive/40" />
			<span
				data-testid="loops-v4-unread-divider"
				className="rounded-full bg-destructive/10 px-2.5 py-1 font-mono text-[9px] font-bold uppercase tracking-[0.11em] text-destructive"
			>
				{t('related.timeline.polishUnread', { count })}
			</span>
			<button
				type="button"
				onClick={onMarkRead}
				className="text-[10.5px] font-semibold text-muted-foreground transition-colors hover:text-foreground"
			>
				{t('related.timeline.markRead')}
			</button>
			<span aria-hidden="true" className="h-px w-3 bg-destructive/40" />
		</div>
	)
}

/**
 * D8 EARLIER divider (bet/d166-loops-v4-polish). Renders inline at the
 * boundary between the current window (last seven days) and older activity
 * so scrolling past it reads as crossing from "current" to "earlier". Copy
 * verbatim: `EARLIER`, mono, muted-foreground (which is `--kc4c4cc` per the
 * shipped token, matching the SPEC). Purely visual — never focusable, never
 * announced to screen readers (`aria-hidden`), no interaction. The stream
 * behind it already has its own rail so the divider only needs to punctuate.
 */
function EarlierDivider() {
	const { t } = useTranslation('objects')
	return (
		<div aria-hidden="true" className="relative z-[3] flex items-center gap-2.5 pb-1.5 pt-2">
			<span className="h-px flex-1 bg-muted" />
			<span
				data-testid="loops-v4-earlier-divider"
				className="rounded-full bg-muted px-2.5 py-1 font-mono text-[9px] font-bold uppercase tracking-[0.11em] text-muted-foreground"
			>
				{t('related.timeline.earlier')}
			</span>
			<span className="h-px w-3 bg-muted" />
		</div>
	)
}

/** "for 12 min" on the live row, counted from the session's start. */
function LiveFor({ startedAt }: { startedAt: string | null }) {
	const { t } = useTranslation('objects')
	const duration = useDuration(startedAt, formatDurationCoarse)
	if (!duration) return null
	return (
		<span className="shrink-0 text-xs text-muted-foreground">
			{t('detail.timeline.liveFor', { duration })}
		</span>
	)
}

/**
 * A structured session row (work-state-roll-up flag): icon on the rail, time, the agent, what it
 * did, a Session chip that opens the session, and for a finished session the comment it left
 * ("Result posted"). The newest session also carries the Last output box. A session with no
 * linked object shows the agent and the chip with no object link; nothing here reads "unknown".
 */
function SessionRow({
	entry,
	actorsById,
	workspaceId,
}: {
	entry: SessionTimelineRow
	actorsById: Map<string, ActorListItem>
	workspaceId: string
}) {
	const { t } = useTranslation('objects')
	const agent = entry.agentId ? actorsById.get(entry.agentId) : undefined
	const failed = entry.phase === 'ended-without-result'
	const live = entry.phase === 'live'
	const Icon = failed ? AlertCircle : entry.phase === 'finished' ? CheckCircle2 : Play
	return (
		<div className="relative py-[3px] pl-9" data-testid="session-row" data-phase={entry.phase}>
			<span
				aria-hidden="true"
				className={cn(
					'absolute left-[6px] top-[5px] flex size-4 items-center justify-center rounded-full bg-background',
					failed ? 'text-destructive' : 'text-muted-foreground',
				)}
			>
				{live ? <span className="size-2 rounded-full bg-violet" /> : <Icon size={12} />}
			</span>
			<div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 text-[12.5px] leading-[1.45]">
				{live && (
					<span className="w-[46px] shrink-0 text-[10px] uppercase tabular-nums text-muted-foreground">
						{t('detail.timeline.now')}
					</span>
				)}
				{!live && entry.time && (
					<RelativeTime
						date={entry.time}
						compact
						className="w-[46px] shrink-0 text-[10px] uppercase tabular-nums text-muted-foreground"
					/>
				)}
				{failed ? (
					<span className="min-w-0 text-muted-foreground">
						<span className="font-bold text-foreground">
							{agent?.name ?? t('detail.timeline.agent')}
						</span>
						{t('detail.timeline.sessionEndedWithoutResult')}
					</span>
				) : (
					<>
						<span className="font-bold text-foreground">
							{agent?.name ?? t('detail.timeline.agent')}
						</span>
						<span className="min-w-0 text-muted-foreground">
							{t(`detail.timeline.sessionPhase.${entry.phase}`)}
						</span>
						{live && <LiveFor startedAt={entry.time} />}
					</>
				)}
				{entry.object && (
					<span className="flex min-w-0 items-baseline gap-1.5">
						<span className="shrink-0 text-xs text-muted-foreground">
							{t('detail.timeline.onItem')}
						</span>
						<Link
							to="/$workspaceId/objects/$objectId"
							params={{ workspaceId, objectId: entry.object.id }}
							className="min-w-0 truncate text-xs text-foreground hover:underline"
						>
							{entry.object.title || t('detail.timeline.openItem')}
						</Link>
					</span>
				)}
				<Link
					to="/$workspaceId/sessions/$sessionId"
					params={{ workspaceId, sessionId: entry.sessionId }}
					className="inline-flex min-w-0 items-center gap-1.5 rounded-[7px] border border-border bg-background px-2 py-[2px] text-[11.5px] font-semibold text-secondary-foreground transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					{agent && <ActorAvatar name={agent.name} type={agent.type} size="sm" />}
					<span className="truncate">{t('detail.timeline.sessionChip')}</span>
				</Link>
			</div>
			{entry.failureReason && (
				<p className="mt-1 sm:pl-[56px] text-xs text-muted-foreground">{entry.failureReason}</p>
			)}
			{entry.result && (
				<div className="mt-1 sm:ml-[56px] min-w-0 rounded-md bg-muted/60 px-2.5 py-1.5 text-xs text-muted-foreground">
					<span className="font-semibold text-foreground">{t('detail.timeline.resultPosted')}</span>
					<span className="mx-1.5" aria-hidden="true">
						·
					</span>
					<span className="break-words">{entry.result.text}</span>
				</div>
			)}
			{entry.carriesLastOutput && (
				<LastOutputBox
					sessionId={entry.sessionId}
					workspaceId={workspaceId}
					logsKept={entry.logsKept}
					live={entry.phase === 'live'}
					className="mt-1 sm:ml-[56px]"
				/>
			)}
		</div>
	)
}

function EventRow({
	entry,
	actorsById,
	workspaceId,
}: {
	entry: Extract<TimelineEntry, { kind: 'event' }>
	actorsById: Map<string, ActorListItem>
	workspaceId: string
}) {
	const { t } = useTranslation('objects')
	const actor = entry.actorId ? actorsById.get(entry.actorId) : undefined
	const who = actor?.name ?? t('related.timeline.someone')

	// An edge row is not a sentence — the mockup reads it as `<when> <verb>
	// <object>` behind a square node (1258–1272), so the linked object is the
	// row rather than a trailer on someone's name.
	if (entry.isRelationship && entry.reference) {
		return (
			<div className="relative flex flex-wrap items-center gap-x-2.5 gap-y-1 py-1 pl-9">
				<span
					aria-hidden="true"
					className="absolute left-[10px] top-[11px] size-2 rounded-[2px] border-[1.5px] border-border-strong bg-background"
				/>
				{entry.time && (
					<RelativeTime
						date={entry.time}
						compact
						className="w-[46px] shrink-0 text-[10px] uppercase tabular-nums text-muted-foreground"
					/>
				)}
				<span className="shrink-0 text-[12.5px] text-muted-foreground">{entry.reference.verb}</span>
				{entry.reference.file ? (
					<FileReferenceChip file={entry.reference.file} workspaceId={workspaceId} />
				) : entry.reference.sessionId ? (
					<SessionReferenceChip
						sessionId={entry.reference.sessionId}
						workspaceId={workspaceId}
						actorsById={actorsById}
					/>
				) : (
					<ObjectReference
						objectId={entry.reference.objectId}
						workspaceId={workspaceId}
						object={entry.reference.object}
						variant="inline"
						className="min-w-0 text-xs"
					/>
				)}
			</div>
		)
	}

	return (
		// Mockup 1177–1191: a hollow 8px node on the rail, the time in its own
		// 46px column, then one sentence — the event's weight comes from the
		// bold actor name, not from a filled dot or an uppercase badge.
		<div className="relative py-[3px] pl-9">
			<span
				aria-hidden="true"
				className={cn(
					'absolute left-[10px] top-2 size-2 rounded-full border-2 bg-background',
					DOT_TONE_CLASSES[entry.chipTone],
				)}
			/>
			<div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 text-[12.5px] leading-[1.45]">
				{entry.time && (
					<RelativeTime
						date={entry.time}
						compact
						className="w-[46px] shrink-0 text-[10px] uppercase tabular-nums text-muted-foreground"
					/>
				)}
				<span className="font-bold text-foreground">{who}</span>
				<span className="min-w-0 text-muted-foreground">{entry.text}</span>
				{/* Only a status move carries a chip — it names the state the object
				    landed in. Every other event says what happened in its sentence,
				    so an "Update" badge would just repeat the row. */}
				{entry.isStatusChange && entry.newStatus && (
					<Badge
						variant="outline"
						className={cn(
							'shrink-0 rounded-[7px] px-2 py-[3px] text-[11.5px] font-semibold',
							CHIP_TONE_CLASSES[entry.chipTone],
						)}
					>
						{statusPhrase(entry.newStatus)}
					</Badge>
				)}
				{entry.reference && (
					<span className="flex min-w-0 items-baseline gap-1.5">
						<span className="shrink-0 text-xs text-muted-foreground">{entry.reference.verb}</span>
						{entry.reference.file ? (
							<FileReferenceChip file={entry.reference.file} workspaceId={workspaceId} />
						) : entry.reference.sessionId ? (
							<SessionReferenceChip
								sessionId={entry.reference.sessionId}
								workspaceId={workspaceId}
								actorsById={actorsById}
							/>
						) : (
							<ObjectReference
								objectId={entry.reference.objectId}
								workspaceId={workspaceId}
								object={entry.reference.object}
								variant="inline"
								className="min-w-0 text-xs"
							/>
						)}
					</span>
				)}
			</div>
		</div>
	)
}

/**
 * Inline chip for a file endpoint on a relationship row. Renders the file's
 * name + file icon and links to the file viewer — same reading as the right
 * sidebar's file list. Falls back to the file id when the name is missing so
 * the row never reads as unlabelled.
 */
function FileReferenceChip({
	file,
	workspaceId,
}: {
	file: GraphFileSummary
	workspaceId: string
}) {
	return (
		<Link
			to="/$workspaceId/files/$fileId"
			params={{ workspaceId, fileId: file.id }}
			target="_blank"
			rel="noopener noreferrer"
			className="inline-flex min-w-0 items-center gap-1.5 rounded px-1 -mx-1 py-0.5 text-xs text-foreground transition-colors hover:bg-accent/50 focus-visible:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
		>
			<FileIcon size={12} className="shrink-0 text-muted-foreground" aria-hidden />
			<span className="truncate">{file.name || file.id}</span>
		</Link>
	)
}

/**
 * The session an edge points at (e.g. the one that produced this object).
 * Names the agent that ran it; if the session or its agent can't be resolved
 * (deleted, still loading) it reads "Session" rather than a made-up status.
 */
function SessionReferenceChip({
	sessionId,
	workspaceId,
	actorsById,
}: {
	sessionId: string
	workspaceId: string
	actorsById: Map<string, ActorListItem>
}) {
	const { t } = useTranslation('objects')
	const { data: session } = useSession(sessionId, workspaceId)
	const actor = session ? actorsById.get(session.actorId) : undefined
	const label = actor
		? t('related.timeline.sessionOf', { name: actor.name })
		: t('related.timeline.chip.session')
	const className =
		'inline-flex min-w-0 items-center gap-1.5 rounded px-1 -mx-1 py-0.5 text-xs text-foreground'

	if (!actor) return <span className={className}>{label}</span>
	return (
		<Link
			to="/$workspaceId/agents/$agentId"
			params={{ workspaceId, agentId: actor.id }}
			className={cn(
				className,
				'transition-colors hover:bg-accent/50 focus-visible:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
			)}
		>
			<ActorAvatar name={actor.name} type={actor.type} size="sm" />
			<span className="truncate">{label}</span>
		</Link>
	)
}
