import { ActorAvatar } from '@/components/shared/actor-avatar'
import { LastOutputBox } from '@/components/shared/last-output-box'
import { WorkStatePopover } from '@/components/shared/work-state-popover'
import { Button } from '@/components/ui/button'
import { useActor, useActors } from '@/hooks/use-actors'
import { useDuration } from '@/hooks/use-duration'
import { useObjectSessionActivity } from '@/hooks/use-object-session-activity'
import type { ObjectWorkState } from '@/hooks/use-object-work-state'
import { useSession } from '@/hooks/use-sessions'
import type { ObjectResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { formatDurationCoarse } from '@/lib/format-duration'
import i18n from '@/lib/i18n'
import { toPopoverResult } from '@/lib/object-work-state-result'
import { type WorkState, formatAge } from '@/lib/work-state'
import { Link } from '@tanstack/react-router'
import { Check, CircleHelp, Clock, MessageCircleQuestion } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

/** The visible word for each state, on the chip and as the banner's lead. */
export const WORK_STATE_WORD: Record<WorkState | 'unknown', string> = {
	get working() {
		return i18n.t('objects:workState.working')
	},
	get waiting() {
		return i18n.t('objects:workState.waiting')
	},
	get stalled() {
		return i18n.t('objects:workState.stalled')
	},
	get idle() {
		return i18n.t('objects:workState.idle')
	},
	get done() {
		return i18n.t('objects:workState.done')
	},
	get unknown() {
		return i18n.t('objects:workState.unknown')
	},
}

const DOT: Record<WorkState | 'unknown', string> = {
	working: 'bg-success',
	waiting: 'bg-error ring-2 ring-error/25',
	stalled: 'bg-warning',
	idle: 'bg-muted-foreground opacity-70',
	done: 'bg-success',
	unknown: 'border border-muted-foreground bg-transparent',
}

const CHIP_TONE: Record<WorkState | 'unknown', string> = {
	working: 'bg-status-active-bg text-status-active-text',
	waiting: 'bg-status-blocked-bg text-status-blocked-text',
	stalled: 'bg-status-in_review-bg text-status-in_review-text',
	idle: 'bg-transparent text-muted-foreground',
	done: 'bg-status-done-bg text-status-done-text',
	unknown: 'bg-transparent text-muted-foreground',
}

// Banner surfaces, the same for a bet and a task: working bg-secondary/50, waiting bg-ask-surface,
// stalled bg-status-in_review-bg, idle none, done bg-status-done-bg.
const BANNER_SURFACE: Record<WorkState | 'unknown', string> = {
	working: 'bg-secondary/50',
	waiting: 'bg-ask-surface border border-border',
	stalled: 'bg-status-in_review-bg',
	idle: 'bg-transparent border border-dashed border-border',
	done: 'bg-status-done-bg',
	unknown: 'bg-transparent border border-dashed border-border',
}

function ariaLabel(state: WorkState | 'unknown', line: string | null): string {
	return i18n.t('objects:workState.aria', {
		state: WORK_STATE_WORD[state].toLowerCase(),
		line: line ? ` ${line}.` : '',
	})
}

/**
 * The work state on the meta line, after the Status pill. A word beside a static dot, so colour is
 * never the only signal. Once the state is known it is a button that opens the same popover as the
 * Objects list (state, agent, start, Last output, Open session). While the lookup failed it is a
 * plain word with Retry.
 */
export function WorkStateChip({
	object,
	workspaceId,
	workState,
	onRetry,
}: {
	object: ObjectResponse
	workspaceId: string
	workState: ObjectWorkState
	onRetry?: () => void
}) {
	const { t } = useTranslation('objects')
	if (workState.status === 'loading') return null
	const state: WorkState | 'unknown' = workState.result?.state ?? 'unknown'
	const line = workState.result?.line ?? null
	const popoverResult = toPopoverResult(object, workState)
	const face = (
		<>
			<span
				aria-hidden="true"
				className={cn('inline-block size-2 shrink-0 rounded-full', DOT[state])}
			/>
			{WORK_STATE_WORD[state]}
		</>
	)
	const chipClass = cn(
		'inline-flex items-center gap-1.5 rounded-[7px] px-2 py-[3px] font-semibold',
		CHIP_TONE[state],
	)
	return (
		<span className="inline-flex items-center gap-1.5">
			{popoverResult ? (
				<WorkStatePopover
					result={popoverResult}
					object={object}
					workspaceId={workspaceId}
					className={cn(chipClass, 'text-xs leading-[inherit] hover:opacity-90')}
					ariaLabel={`${ariaLabel(state, line)} ${t('workState.showDetails')}`}
				>
					{face}
				</WorkStatePopover>
			) : (
				<span role="img" aria-label={ariaLabel(state, line)} className={chipClass}>
					{face}
				</span>
			)}
			{state === 'unknown' && onRetry && (
				<button
					type="button"
					onClick={onRetry}
					className="text-[11.5px] font-semibold text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					{t('workState.retry')}
				</button>
			)}
		</span>
	)
}

/** Agent behind a session: its name, avatar data, start time and what it is doing now. */
function useSessionAgent(sessionId: string | null | undefined, workspaceId: string) {
	const { data: session } = useSession(sessionId ?? null, workspaceId)
	const { data: actor } = useActor(session?.actorId ?? '')
	return {
		name: actor?.name,
		id: actor?.id,
		type: actor?.type,
		startedAt: session?.startedAt ?? session?.createdAt ?? null,
		activity: session?.currentActivity ?? null,
	}
}

function SessionLink({
	sessionId,
	workspaceId,
	children,
}: {
	sessionId: string
	workspaceId: string
	children: ReactNode
}) {
	return (
		<Button
			asChild
			size="sm"
			variant="outline"
			className="h-7 shrink-0 rounded-lg px-3 text-[12px] font-semibold"
		>
			<Link to="/$workspaceId/sessions/$sessionId" params={{ workspaceId, sessionId }}>
				{children}
			</Link>
		</Button>
	)
}

/** A bet banner lists this many running tasks, then "+ N more", so a busy bet cannot grow it without limit. */
const MAX_RUNNING_ROWS = 3

/** One running task under a bet banner: agent, task, how long, and its own Open session. */
function RunningTaskRow({ task, workspaceId }: { task: ObjectResponse; workspaceId: string }) {
	const { t } = useTranslation('objects')
	const agent = useSessionAgent(task.activeSessionId, workspaceId)
	const time = useDuration(agent.startedAt, formatDurationCoarse)
	return (
		<li className="flex items-center gap-2.5 text-[12.5px]">
			{agent.name && (
				<ActorAvatar
					id={agent.id}
					name={agent.name}
					type={agent.type ?? 'agent'}
					size="sm"
					className="size-5 shrink-0 text-[8.5px]"
				/>
			)}
			<span className="shrink-0 font-semibold">{agent.name ?? t('workState.agent')}</span>
			<Link
				to="/$workspaceId/objects/$objectId"
				params={{ workspaceId, objectId: task.id }}
				className="min-w-0 flex-1 truncate text-muted-foreground hover:text-foreground hover:underline"
			>
				{task.title ?? t('workState.untitled')}
			</Link>
			{time && <span className="shrink-0 text-muted-foreground">{time}</span>}
			{task.activeSessionId && (
				<SessionLink sessionId={task.activeSessionId} workspaceId={workspaceId}>
					{t('workState.openSession')}
				</SessionLink>
			)}
		</li>
	)
}

function Glyph({ state, queued }: { state: WorkState | 'unknown'; queued: boolean }) {
	if (queued) return <Clock aria-hidden className="size-4 shrink-0 text-muted-foreground" />
	if (state === 'done')
		return <Check aria-hidden className="size-4 shrink-0 text-status-done-text" />
	if (state === 'waiting')
		return <MessageCircleQuestion aria-hidden className="size-4 shrink-0 text-muted-foreground" />
	if (state === 'unknown')
		return <CircleHelp aria-hidden className="size-4 shrink-0 text-muted-foreground" />
	return (
		<span
			aria-hidden="true"
			className={cn('ml-1 mr-0.5 inline-block size-2 shrink-0 rounded-full', DOT[state])}
		/>
	)
}

/** The Last output line under a stalled task banner: the newest session's last line, only while its log is kept. */
function StalledLastOutput({ objectId, workspaceId }: { objectId: string; workspaceId: string }) {
	const { data: activity } = useObjectSessionActivity(workspaceId, objectId)
	const latest = activity?.sessions[0]
	if (!latest) return null
	return (
		<LastOutputBox
			sessionId={latest.session_id}
			workspaceId={workspaceId}
			logsKept={latest.logs_kept}
			className="mt-2 bg-background/60"
		/>
	)
}

export interface ObjectStateBannerProps {
	object: ObjectResponse
	workspaceId: string
	workState: ObjectWorkState
	/** The open question for the reader, and the handler of its Answer button. */
	ask?: { text: string; actorName?: string; actorId?: string; actorType?: string } | null
	onAnswer: () => void
	/** Left empty on purpose: the Ask for an update task puts its button here on a stalled banner. */
	askForUpdateSlot?: ReactNode
}

/**
 * The one state banner of the shared object page: five states (working, waiting, stalled, idle,
 * done) plus unknown when the lookup failed. A task banner names one agent and one session; a bet
 * banner lists one row per running task. Every state has a word, not only a colour.
 */
export function ObjectStateBanner({
	object,
	workspaceId,
	workState,
	ask,
	onAnswer,
	askForUpdateSlot,
}: ObjectStateBannerProps) {
	const { t } = useTranslation('objects')
	const isBet = object.type === 'bet'
	const { data: actors } = useActors(workspaceId)
	const agent = useSessionAgent(object.activeSessionId, workspaceId)
	const time = useDuration(agent.startedAt, formatDurationCoarse)
	const driverName = actors?.find((a) => a.id === object.driver)?.name
	const result = workState.result
	const state: WorkState | 'unknown' = result?.state ?? 'unknown'

	if (workState.status === 'loading') {
		return (
			<div
				aria-hidden="true"
				className="h-[46px] animate-pulse rounded-xl bg-secondary/50 motion-reduce:animate-none"
			/>
		)
	}

	// Insights and other types show a banner only while an agent is on them or someone is asked.
	if (
		object.type !== 'bet' &&
		object.type !== 'task' &&
		state !== 'working' &&
		state !== 'waiting'
	) {
		return null
	}

	const line = result?.line ?? null
	const queued = !isBet && state === 'idle' && line === 'Queued'
	const agentName = agent.name ?? driverName
	const sinceMs = object.updatedAt ? Date.now() - Date.parse(object.updatedAt) : null
	const ago =
		sinceMs !== null && !Number.isNaN(sinceMs)
			? t('workState.ago', { age: formatAge(sinceMs) })
			: null

	let lead: string = WORK_STATE_WORD[state]
	let text: string | null = null
	let actions: ReactNode = null
	let rows: ReactNode = null

	if (state === 'unknown') {
		lead = t('workState.unknownLead')
		text = t('workState.unknownText')
		actions = (
			<Button
				size="sm"
				variant="outline"
				onClick={workState.retry}
				className="h-7 shrink-0 rounded-lg px-3 text-[12px] font-semibold"
			>
				{t('workState.retry')}
			</Button>
		)
	} else if (state === 'working') {
		if (isBet) {
			const running = result?.byState?.working ?? []
			lead = t('workState.tasksRunning', { count: running.length })
			const runningTasks = workState.tasks.filter((task) => running.some((r) => r.id === task.id))
			const hidden = runningTasks.length - MAX_RUNNING_ROWS
			rows = (
				<ul className="mt-2 space-y-1.5">
					{runningTasks.slice(0, MAX_RUNNING_ROWS).map((task) => (
						<RunningTaskRow key={task.id} task={task} workspaceId={workspaceId} />
					))}
					{hidden > 0 && (
						<li className="text-[12px] text-muted-foreground">
							{t('workState.more', { count: hidden })}
						</li>
					)}
				</ul>
			)
		} else {
			lead = t('workState.agentWorking', { name: agent.name ?? t('workState.agent') })
			text =
				[time ? t('workState.startedAgo', { time }) : null, agent.activity]
					.filter(Boolean)
					.join(' · ') || null
			if (object.activeSessionId) {
				actions = (
					<SessionLink sessionId={object.activeSessionId} workspaceId={workspaceId}>
						{t('workState.openSession')}
					</SessionLink>
				)
			}
		}
	} else if (state === 'waiting') {
		if (ask) {
			lead = ask.actorName
				? t('workState.asks', { name: ask.actorName })
				: t('workState.openQuestion')
			text = ask.text
			actions = (
				<Button
					size="sm"
					onClick={onAnswer}
					className="h-7 shrink-0 rounded-lg px-3 text-[12px] font-semibold"
					data-ask-answer
				>
					{t('workState.answerIt')}
				</Button>
			)
		} else if (isBet) {
			text = line ? t('workState.needsDecision', { line }) : t('workState.taskNeedsDecision')
		} else {
			text = object.activeSessionId
				? t('workState.waitingForReply', { name: agentName ?? t('workState.theAgent') })
				: t('workState.decisionOpen')
			if (object.activeSessionId) {
				actions = (
					<SessionLink sessionId={object.activeSessionId} workspaceId={workspaceId}>
						{t('workState.openSession')}
					</SessionLink>
				)
			}
		}
	} else if (state === 'stalled') {
		if (isBet) {
			const n = result?.byState?.stalled.length ?? 0
			text = t('workState.stalledBet', { line: line ?? t('workState.silent'), count: n })
		} else {
			const quiet = result?.stalledMs != null ? formatAge(result.stalledMs) : null
			text =
				line === 'Last session failed'
					? agentName
						? t('workState.lastFailedNamed', { name: agentName })
						: t('workState.lastFailed')
					: t('workState.claimedNoUpdate', {
							who: agentName
								? t('workState.claimedBy', { name: agentName })
								: t('workState.claimed'),
							ago: quiet ? ` ${t('workState.ago', { age: quiet })}` : '',
						})
			if (object.last_session) {
				actions = (
					<SessionLink sessionId={object.last_session.id} workspaceId={workspaceId}>
						{t('workState.openLastSession')}
					</SessionLink>
				)
			}
		}
	} else if (state === 'done') {
		text = isBet
			? t('workState.allDone', { count: result?.total ?? 0 }) +
				(ago ? ` ${t('workState.finishedAgo', { ago })}` : '')
			: (agentName ? t('workState.finishedBy', { name: agentName }) : t('workState.finished')) +
				(ago ? ` ${ago}` : '')
	} else if (queued) {
		lead = t('workState.queued')
		text = t('workState.acceptedWaiting', { name: agentName ?? t('workState.theAgent') })
	} else if (isBet) {
		text = line === 'No tasks yet' ? t('workState.betNoTasks') : t('workState.noTaskRunning')
	} else {
		text =
			object.status === 'backlog' || object.status === 'todo'
				? t('workState.nobodyClaimed') +
					(driverName ? ` ${t('workState.isTheDriver', { name: driverName })}` : '')
				: t('workState.noSession')
	}

	return (
		<section
			aria-label={ariaLabel(state, line)}
			data-work-state={state}
			className={cn(
				'rounded-xl px-3.5 py-2.5 text-[13.5px] text-foreground',
				BANNER_SURFACE[state],
			)}
		>
			<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
				<Glyph state={state} queued={queued} />
				<p className="min-w-0 flex-1 basis-48 line-clamp-2">
					<span className="font-semibold">{lead}</span>
					{text && <span className="text-muted-foreground"> {text}</span>}
				</p>
				{actions}
				{state === 'stalled' && askForUpdateSlot}
			</div>
			{rows}
			{state === 'stalled' && !isBet && (
				<StalledLastOutput objectId={object.id} workspaceId={workspaceId} />
			)}
		</section>
	)
}
