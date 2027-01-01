import { AskForUpdateButton } from '@/components/objects/ask-for-update-button'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { DOT_COLOR, ROW_TEXT, rowLabel } from '@/components/shared/indicator-badge'
import { LastOutputBox } from '@/components/shared/last-output-box'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { useActor } from '@/hooks/use-actors'
import { useObjectSessionActivity } from '@/hooks/use-object-session-activity'
import { useSession } from '@/hooks/use-sessions'
import { trackWorkStateOpenSessionClicked, trackWorkStatePopoverOpened } from '@/lib/analytics'
import type { BetStatusResult, WorkTaskRef } from '@/lib/bet-status'
import { cn } from '@/lib/cn'
import { formatDurationCoarse } from '@/lib/format-duration'
import i18n from '@/lib/i18n'
import { Link } from '@tanstack/react-router'
import { Check } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

/** The object a popover is for. `driver` and `updatedAt` let a stalled popover offer Ask for an update. */
export interface PopoverObject {
	id: string
	type: string
	driver?: string | null
	updatedAt?: string | null
}

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

/** "12 min", "5 h", "3 days": how long ago, in the words the muted line uses. */
function formatAge(ms: number): string {
	if (ms < DAY_MS) return formatDurationCoarse(ms)
	const days = Math.floor(ms / DAY_MS)
	return i18n.t('leftovers:mergechat.workState.ageDaysCount', { count: days })
}

function startedAgo(startedAt: string | null | undefined): string | null {
	if (!startedAt) return null
	const ms = Date.now() - Date.parse(startedAt)
	if (Number.isNaN(ms)) return null
	return i18n.t('leftovers:mergechat.popover.startedAgo', { age: formatAge(Math.max(ms, 0)) })
}

/** The muted line under a work state: "2 tasks running", "Silent for 3 days". Null when there is none. */
export function workStateLine(result: BetStatusResult, now: number = Date.now()): string | null {
	if (result.state === 'progressing') {
		const n = result.runningTasks?.length ?? result.pendingAction?.tasks.length ?? 0
		return n > 0 ? i18n.t('leftovers:mergechat.workState.tasksRunning', { count: n }) : null
	}
	if (result.state === 'stalled') {
		const ts = result.latestTask?.updatedAt ? Date.parse(result.latestTask.updatedAt) : Number.NaN
		return Number.isNaN(ts)
			? i18n.t('leftovers:mergechat.workState.silent')
			: i18n.t('leftovers:mergechat.workState.silentFor', { age: formatAge(Math.max(now - ts, 0)) })
	}
	if (result.state === 'waiting_on_human')
		return i18n.t('leftovers:mergechat.popover.waitingDecision')
	return null
}

/**
 * The work state of an object on a list row, as a button that opens a popover: who is on it,
 * when they started, their last output, and a way into the session. Opens on hover (desktop) and
 * on click, Enter or Space; Escape closes it and returns focus to the button.
 */
export function WorkStatePopover({
	result,
	object,
	workspaceId,
	className,
	children,
	ariaLabel,
}: {
	result: BetStatusResult
	object: PopoverObject
	workspaceId: string
	className?: string
	/** Draws the button's face instead of the row's dot and word (the object page chip). */
	children?: ReactNode
	/** Replaces the default label when the face says something else (the chip's own words). */
	ariaLabel?: string
}) {
	const { t } = useTranslation('leftovers')
	const [open, setOpen] = useState(false)
	const triggerRef = useRef<HTMLButtonElement>(null)
	const contentRef = useRef<HTMLDivElement>(null)
	// A popover opened by click or key stays until dismissed; one opened by hover closes when the
	// pointer leaves. Hover must never pull focus into the popover.
	const pinned = useRef(false)
	// Set when a click or key opened it and it closes without a click outside: focus goes back.
	const returnFocus = useRef(false)
	const closedOutside = useRef(false)
	const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	const state = result.state
	// The roll-up writes its own muted line; results built by hand fall back to the local one.
	const line = result.mutedLine ?? workStateLine(result)
	const label = rowLabel(result)
	const staticDot = result.workState && state === 'progressing'

	const clearCloseTimer = useCallback(() => {
		if (closeTimer.current) clearTimeout(closeTimer.current)
		closeTimer.current = undefined
	}, [])
	useEffect(() => clearCloseTimer, [clearCloseTimer])

	const openRef = useRef(false)
	const changeOpen = useCallback(
		(next: boolean) => {
			clearCloseTimer()
			// One event per opening, however it was opened (hover, then click, still counts once).
			// Not inside a state updater: React runs those twice in development.
			if (next && !openRef.current) {
				trackWorkStatePopoverOpened({ state, object_type: object.type })
			}
			openRef.current = next
			setOpen(next)
			if (!next) {
				returnFocus.current = pinned.current && !closedOutside.current
				pinned.current = false
			} else {
				closedOutside.current = false
			}
		},
		[clearCloseTimer, state, object.type],
	)

	return (
		<Popover open={open} onOpenChange={changeOpen}>
			<PopoverAnchor asChild>
				<button
					ref={triggerRef}
					type="button"
					data-testid="work-state-trigger"
					className={cn(
						'inline-flex shrink-0 items-center gap-1.5 rounded px-1 py-0.5 text-xs leading-none transition-colors hover:bg-secondary',
						'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
						ROW_TEXT[state],
						className,
					)}
					aria-label={
						ariaLabel ??
						(line
							? t('mergechat.popover.ariaWithLine', { label, line })
							: t('mergechat.popover.aria', { label }))
					}
					aria-haspopup="dialog"
					aria-expanded={open}
					onClick={(e) => {
						// The row opens the object on a click; this button only opens the popover.
						e.stopPropagation()
						pinned.current = true
						changeOpen(true)
					}}
					onKeyDown={(e) => {
						// Keep Enter, Space and the row's own shortcuts from reaching the row.
						e.stopPropagation()
						if (e.key === 'Escape' && open) {
							e.preventDefault()
							changeOpen(false)
						}
					}}
					onMouseEnter={() => {
						clearCloseTimer()
						if (!open) changeOpen(true)
					}}
					onMouseLeave={() => {
						if (pinned.current) return
						closeTimer.current = setTimeout(() => changeOpen(false), 150)
					}}
				>
					{children ?? (
						<>
							{result.workState && state === 'done' ? (
								<Check aria-hidden="true" className="h-3 w-3 shrink-0" />
							) : (
								<span
									aria-hidden="true"
									className={cn(
										'inline-block h-2 w-2 shrink-0 rounded-full',
										staticDot ? 'bg-success' : DOT_COLOR[state],
										state === 'waiting_on_human' && 'ring-2 ring-error/25',
									)}
								/>
							)}
							{label}
						</>
					)}
				</button>
			</PopoverAnchor>
			<PopoverContent
				ref={contentRef}
				align="start"
				sideOffset={6}
				className="w-80 p-3.5"
				aria-label={t('mergechat.popover.details')}
				// The popover is portaled, but React still bubbles its clicks to the row.
				onClick={(e) => e.stopPropagation()}
				onKeyDown={(e) => e.stopPropagation()}
				onMouseEnter={clearCloseTimer}
				onMouseLeave={() => {
					if (pinned.current) return
					closeTimer.current = setTimeout(() => changeOpen(false), 150)
				}}
				onInteractOutside={(e) => {
					// A press on the trigger is not outside: without this a hover-opened popover closes on
					// pointer down and the click reopens it, which counts a second opening.
					if (triggerRef.current?.contains(e.target as Node)) {
						e.preventDefault()
						return
					}
					closedOutside.current = true
				}}
				onOpenAutoFocus={(e) => {
					// Focus moves in only when a click or key opened it, never on hover.
					if (!pinned.current) e.preventDefault()
				}}
				onCloseAutoFocus={(e) => {
					e.preventDefault()
					// Escape returns focus to the button; a hover that ends, or a click elsewhere, leaves it.
					if (returnFocus.current) triggerRef.current?.focus()
					returnFocus.current = false
				}}
			>
				<WorkStatePopoverBody
					result={result}
					object={object}
					workspaceId={workspaceId}
					line={line}
				/>
			</PopoverContent>
		</Popover>
	)
}

const HEADER: Record<BetStatusResult['state'], string> = {
	progressing: 'mergechat.workFilter.chip.progressing',
	waiting_on_human: 'mergechat.workFilter.chip.waiting_on_human',
	stalled: 'mergechat.workFilter.chip.stalled',
	idle: 'mergechat.workFilter.chip.idle',
	done: 'mergechat.workFilter.chip.done',
}

function WorkStatePopoverBody({
	result,
	object,
	workspaceId,
	line,
}: {
	result: BetStatusResult
	object: PopoverObject
	workspaceId: string
	line: string | null
}) {
	const { t } = useTranslation('leftovers')
	const { state } = result
	const running = result.runningTasks ?? []

	return (
		<div className="space-y-3">
			<div>
				<div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground mb-1">
					{t(HEADER[state])}
				</div>
				{line && <p className="text-sm font-semibold leading-snug text-foreground">{line}</p>}
			</div>

			{state === 'progressing' && (
				<>
					<p className="text-xs text-muted-foreground">
						{object.type === 'bet'
							? t('mergechat.popover.betNoSession')
							: t('mergechat.popover.eachTaskOwn')}
					</p>
					<ul className="space-y-3">
						{running.map((task) => (
							<li key={task.id} className="border-t border-border pt-3 first:border-t-0 first:pt-0">
								<RunningTask
									task={task}
									result={result}
									object={object}
									workspaceId={workspaceId}
								/>
							</li>
						))}
					</ul>
				</>
			)}

			{state === 'waiting_on_human' && (
				<ul className="space-y-2">
					{(result.pendingAction?.tasks ?? []).map((task) => (
						<li key={task.id} className="flex items-start justify-between gap-2 text-xs">
							<span className="min-w-0 flex-1 break-words text-foreground">
								{task.title ?? t('shared.editableTitle.untitled')}
							</span>
							<OpenLink
								workspaceId={workspaceId}
								objectId={task.id}
								label={t('mergechat.popover.openTask')}
							/>
						</li>
					))}
				</ul>
			)}

			{state === 'stalled' && (
				<StalledSession result={result} object={object} workspaceId={workspaceId} />
			)}

			{(state === 'idle' || state === 'done') && (
				<p className="text-xs text-muted-foreground">{t('mergechat.popover.noAgent')}</p>
			)}
		</div>
	)
}

/** Who is on it and since when. Takes the agent and start time when the caller already has them. */
function AgentLine({
	agentId,
	startedAt,
}: {
	agentId: string | undefined
	startedAt: string | null | undefined
}) {
	const { t } = useTranslation('leftovers')
	const { data: actor } = useActor(agentId ?? '')
	const started = startedAgo(startedAt)
	if (!agentId) return null
	return (
		<div className="flex min-w-0 items-center gap-2 text-xs">
			{actor && <ActorAvatar name={actor.name} type={actor.type} size="sm" />}
			<span className="truncate font-medium text-foreground">
				{actor?.name ?? t('mergechat.popover.agent')}
			</span>
			{started && <span className="shrink-0 text-muted-foreground">{started}</span>}
		</div>
	)
}

function OpenLink({
	workspaceId,
	objectId,
	label,
}: {
	workspaceId: string
	objectId: string
	label: string
}) {
	return (
		<Link
			to="/$workspaceId/objects/$objectId"
			params={{ workspaceId, objectId }}
			className="shrink-0 text-xs font-medium text-foreground hover:underline"
		>
			{label}
		</Link>
	)
}

function SessionLink({
	sessionId,
	workspaceId,
	label,
	result,
	object,
}: {
	sessionId: string
	workspaceId: string
	label: string
	result: BetStatusResult
	object: PopoverObject
}) {
	return (
		<Link
			to="/$workspaceId/sessions/$sessionId"
			params={{ workspaceId, sessionId }}
			className="inline-flex items-center text-xs font-medium text-foreground hover:underline"
			onClick={() =>
				trackWorkStateOpenSessionClicked({ state: result.state, object_type: object.type })
			}
		>
			{label}
		</Link>
	)
}

/** One running task: its title, the agent and start time, the last output, and the way in. */
function RunningTask({
	task,
	result,
	object,
	workspaceId,
}: {
	task: WorkTaskRef
	result: BetStatusResult
	object: PopoverObject
	workspaceId: string
}) {
	const { t } = useTranslation('leftovers')
	const sessionId = task.activeSessionId
	const { data: session } = useSession(sessionId, workspaceId)
	return (
		<div className="space-y-1.5">
			{object.type === 'bet' && (
				<div className="break-words text-xs text-muted-foreground">
					{task.title ?? t('shared.editableTitle.untitled')}
				</div>
			)}
			<AgentLine agentId={session?.actorId} startedAt={session?.startedAt} />
			{sessionId && <LastOutputBox sessionId={sessionId} workspaceId={workspaceId} logsKept live />}
			<div className="flex items-center gap-3">
				{sessionId && (
					<SessionLink
						sessionId={sessionId}
						workspaceId={workspaceId}
						label={t('mergechat.popover.openSession')}
						result={result}
						object={object}
					/>
				)}
				<OpenLink
					workspaceId={workspaceId}
					objectId={task.id}
					label={t('mergechat.popover.openTask')}
				/>
			</div>
		</div>
	)
}

/** A stalled object: the agent that last worked on it, their last output, and Open last session. */
function StalledSession({
	result,
	object,
	workspaceId,
}: {
	result: BetStatusResult
	object: PopoverObject
	workspaceId: string
}) {
	const { t } = useTranslation('leftovers')
	// A bet has no session of its own: its last session is the one on the task that moved last.
	const subjectId = result.latestTask?.id ?? object.id
	const { data: activity } = useObjectSessionActivity(workspaceId, subjectId)
	// Newest first. The Last output box only draws when the session's logs are still kept.
	const latest = activity?.sessions[0]
	// How long it has been quiet: the task that moved last on a bet, else the object itself.
	const quietSince = Date.parse(result.latestTask?.updatedAt ?? object.updatedAt ?? '')
	const stalledMs = Number.isNaN(quietSince) ? null : Math.max(Date.now() - quietSince, 0)
	return (
		<div className="space-y-1.5">
			{latest && <AgentLine agentId={latest.agent_id} startedAt={latest.started_at} />}
			{latest && (
				<LastOutputBox
					sessionId={latest.session_id}
					workspaceId={workspaceId}
					logsKept={latest.logs_kept}
				/>
			)}
			<div className="flex items-center gap-3">
				{latest && (
					<SessionLink
						sessionId={latest.session_id}
						workspaceId={workspaceId}
						label={t('mergechat.popover.openLastSession')}
						result={result}
						object={object}
					/>
				)}
				{result.latestTask && (
					<OpenLink
						workspaceId={workspaceId}
						objectId={result.latestTask.id}
						label={t('mergechat.popover.openTask')}
					/>
				)}
			</div>
			{object.driver && (
				<AskForUpdateButton
					object={{ id: object.id, type: object.type, driver: object.driver }}
					workspaceId={workspaceId}
					stalledMs={stalledMs}
					showHelper
				/>
			)}
		</div>
	)
}
