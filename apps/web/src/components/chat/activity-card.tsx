import type { ActivityStep } from '@/components/agents/session-log-transcript'
import { QuestionOptions } from '@/components/chat/question-options'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { useActor } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import { useRetryMessage } from '@/hooks/use-conversation'
import type { MessageTurnActivity } from '@/hooks/use-conversation-activity'
import { useDuration } from '@/hooks/use-duration'
import { useSession, useStopSession } from '@/hooks/use-sessions'
import { secondsSince, trackChatStopClicked } from '@/lib/analytics'
import type { MessageResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { type StepIcon, plainStateLine, plainStepRow } from '@/lib/plain-activity'
import {
	AlertTriangle,
	Brain,
	Check,
	ChevronDown,
	FileText,
	Globe,
	ListChecks,
	Loader2,
	MessageCircleQuestion,
	MessageSquare,
	Pencil,
	RotateCcw,
	Save,
	Search,
	Terminal,
	Wrench,
} from 'lucide-react'
import { type ReactNode, useState } from 'react'

// Behind the flag chat-activity-v2. MessageActivity reads the flag once and picks this card or the
// row it replaces; nothing here reads it.

interface ActivityCardProps {
	workspaceId: string
	turn: MessageTurnActivity
	/** `block` sits under the message that triggered it with its own avatar; `inline` is the finished line inside a reply. */
	layout?: 'block' | 'inline'
	/** The message that started this turn, so a failed card can ask the agent again. No message, no Try again. */
	retry?: RetryTarget
}

export interface RetryTarget {
	conversationId: string
	messageId: number
	/** Called once the agent was asked again, so the failed card makes room for the new attempt. */
	onRetried: () => void
}

const STEP_ICONS: Record<StepIcon, typeof Brain> = {
	thought: Brain,
	read: FileText,
	edit: Pencil,
	lookup: Search,
	save: Save,
	web: Globe,
	command: Terminal,
	ask: MessageCircleQuestion,
	reply: MessageSquare,
	plan: ListChecks,
	tool: Wrench,
	error: AlertTriangle,
}

const CARD = 'min-w-0 flex-1 rounded-xl border bg-card px-3 py-3 md:max-w-[660px]'

/**
 * One agent's turn as a single card: what it is doing (once), a Steps list, and for a turn that is
 * over one plain line. Five states: working, failed, stopped, finished, and (through
 * `WaitingCard`) waiting for you.
 */
export function ActivityCard({ workspaceId, turn, layout = 'block', retry }: ActivityCardProps) {
	const { data: actor } = useActor(turn.actorId)
	const name = actor?.name ?? 'Agent'
	const rows = stepRows(turn.steps)

	if (turn.inProgress) {
		return <LiveCard workspaceId={workspaceId} turn={turn} name={name} rows={rows} />
	}
	if (turn.failed) {
		return (
			<EndedCard
				turn={turn}
				name={name}
				tone="error"
				headline={`${name} couldn’t finish.`}
				detail={turn.steps[0]?.text || 'The session could not be started.'}
				rows={rows}
				workspaceId={workspaceId}
				retry={retry}
			/>
		)
	}
	if (turn.stopped) {
		return (
			<EndedCard
				turn={turn}
				name={name}
				headline={`You stopped ${name}.`}
				detail="Send another message to continue."
				workspaceId={workspaceId}
			/>
		)
	}
	if (turn.timedOut) {
		return (
			<EndedCard
				turn={turn}
				name={name}
				detail="Send another message to continue. The next one starts a fresh session with the recent history."
				workspaceId={workspaceId}
			/>
		)
	}
	if (turn.interrupted) {
		return (
			<EndedCard
				turn={turn}
				name={name}
				detail="Couldn't load what the agent is doing. Trying again."
				workspaceId={workspaceId}
			/>
		)
	}
	if (rows.length === 0) return null
	return <FinishedLine rows={rows} name={name} indented={layout === 'block'} />
}

interface Row {
	id: string
	sentence: string
	icon: StepIcon
}

/** The steps that are agent work, each as a plain sentence. A person's own message is not a step. */
function stepRows(steps: ActivityStep[]): Row[] {
	const rows: Row[] = []
	for (const step of steps) {
		const row = plainStepRow(step)
		if (row) rows.push({ id: step.id, ...row })
	}
	return rows
}

function LiveCard({
	workspaceId,
	turn,
	name,
	rows,
}: {
	workspaceId: string
	turn: MessageTurnActivity
	name: string
	rows: Row[]
}) {
	const stopSession = useStopSession(workspaceId)
	const canWrite = useCanWrite()
	// Only a live turn needs its session row: `startedAt` makes the timer a real number.
	const { data: session } = useSession(turn.sessionId, workspaceId)
	const elapsed = useDuration(session?.startedAt)
	const stateLine = plainStateLine(turn.steps)

	return (
		<div className="flex items-start gap-[11px]" data-testid="message-activity-live">
			<Avatar actorId={turn.actorId} name={name} ring="pulse" className="hidden md:block" />
			<div className={cn(CARD, 'border-border-subtle')}>
				<div className="flex items-center gap-2">
					<Avatar actorId={turn.actorId} name={name} ring="pulse" className="md:hidden" />
					<span className="min-w-0 truncate text-[13px] font-bold text-foreground">{name}</span>
					{elapsed ? (
						<span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
							{elapsed}
						</span>
					) : null}
				</div>
				<p
					key={stateLine}
					className="mt-1.5 text-[14px] text-foreground animate-in fade-in duration-150 motion-reduce:animate-none"
				>
					{stateLine}
				</p>
				<StepsRow
					rows={rows}
					live
					label={`Steps · ${rows.length}`}
					action={
						/* While the session is still booting there is no process to stop yet: POST
						   /sessions/:id/stop would 400 on `no container`. Hide it until it is live. */
						turn.starting ? null : (
							<ViewerTooltip className="inline-flex">
								<Button
									type="button"
									variant="ghost"
									size="sm"
									aria-label={`Stop ${name}`}
									className="min-h-11 px-2 text-[11px] font-bold text-muted-foreground hover:bg-transparent hover:text-foreground md:min-h-6 md:px-0"
									onClick={() => {
										trackChatStopClicked({
											session_id: turn.sessionId,
											seconds_running: secondsSince(session?.startedAt),
										})
										stopSession.mutate(turn.sessionId)
									}}
									disabled={stopSession.isPending || !canWrite}
								>
									Stop
								</Button>
							</ViewerTooltip>
						)
					}
				/>
				{/* Said only when the state changes, never per step or per second. */}
				<output className="sr-only">{`${name} is on it`}</output>
			</div>
		</div>
	)
}

/**
 * Failed, stopped, timed out: a short plain line on a card, no timer. A failed card keeps its Steps
 * (closed) and a Try again; the others have no steps to show, because the turn never loaded any.
 */
function EndedCard({
	turn,
	name,
	headline,
	detail,
	tone = 'neutral',
	rows = [],
	workspaceId,
	retry,
}: {
	turn: MessageTurnActivity
	name: string
	headline?: string
	detail: string
	tone?: 'neutral' | 'error'
	rows?: Row[]
	workspaceId: string
	retry?: RetryTarget
}) {
	const failed = tone === 'error'
	return (
		<div
			className="flex items-start gap-[11px]"
			data-testid={failed ? 'message-activity-failed' : 'message-activity-ended'}
		>
			<Avatar actorId={turn.actorId} name={name} className="hidden md:block" />
			<div className={cn(CARD, failed ? 'border-error' : 'border-border-subtle')}>
				<div className="flex items-center gap-2">
					<Avatar actorId={turn.actorId} name={name} className="md:hidden" />
					{failed ? <AlertTriangle size={14} className="shrink-0 text-error" aria-hidden /> : null}
					{headline ? (
						<p
							role={failed ? 'alert' : 'status'}
							className={cn(
								'min-w-0 text-[14px] font-bold',
								failed ? 'text-error' : 'text-foreground',
							)}
						>
							{headline}
						</p>
					) : null}
				</div>
				<p
					role={headline ? undefined : 'status'}
					className={cn('text-[12px] text-muted-foreground', headline && 'mt-0.5')}
				>
					{detail}
				</p>
				<StepsRow
					rows={rows}
					live={false}
					label={`Steps · ${rows.length}`}
					action={
						failed && retry ? (
							<TryAgain
								workspaceId={workspaceId}
								agentId={turn.actorId}
								name={name}
								retry={retry}
							/>
						) : null
					}
				/>
			</div>
		</div>
	)
}

/** Asks the agent to answer the message that started the failed turn again. */
function TryAgain({
	workspaceId,
	agentId,
	name,
	retry,
}: {
	workspaceId: string
	agentId: string
	name: string
	retry: RetryTarget
}) {
	const canWrite = useCanWrite()
	const retryMessage = useRetryMessage(retry.conversationId, workspaceId)
	return (
		<ViewerTooltip className="inline-flex">
			<Button
				type="button"
				variant="outline"
				size="sm"
				aria-label={`Try ${name} again`}
				className="min-h-11 md:min-h-8"
				disabled={retryMessage.isPending || !canWrite}
				onClick={() =>
					retryMessage.mutate(
						{ messageId: retry.messageId, agentId },
						{ onSuccess: retry.onRetried },
					)
				}
			>
				<RotateCcw aria-hidden />
				Try again
			</Button>
		</ViewerTooltip>
	)
}

/** A finished turn: the one line under the reply. Opening it lists what the agent did. */
function FinishedLine({ rows, name, indented }: { rows: Row[]; name: string; indented: boolean }) {
	const [open, setOpen] = useState(false)
	return (
		<Collapsible
			open={open}
			onOpenChange={setOpen}
			className={cn('min-w-0', indented && 'pl-[39px]')}
			data-testid="message-activity-done"
		>
			<CollapsibleTrigger
				className="flex min-h-11 w-full max-w-full cursor-pointer items-center gap-1.5 py-px text-left text-[11px] text-muted-foreground hover:opacity-65 md:min-h-0"
				aria-label={`Toggle ${name} steps`}
			>
				<span className="min-w-0 truncate">
					{rows.length === 1 ? 'Worked · 1 step' : `Worked · ${rows.length} steps`}
				</span>
				<ChevronDown
					size={11}
					className={cn('shrink-0 text-border-strong transition-transform', open && 'rotate-180')}
					aria-hidden
				/>
			</CollapsibleTrigger>
			<CollapsibleContent>
				<StepList rows={rows} live={false} className="mt-1.5 ml-0.5 max-h-56 overflow-y-auto" />
			</CollapsibleContent>
		</Collapsible>
	)
}

/**
 * The one Steps toggle on a card, with the card's action (Stop, Try again) on the same row to its
 * right. The toggle comes first in the tab order. Both are hidden when there is nothing to show.
 */
function StepsRow({
	rows,
	live,
	label,
	action,
}: {
	rows: Row[]
	live: boolean
	label: string
	action?: ReactNode
}) {
	const [open, setOpen] = useState(false)
	if (rows.length === 0 && !action) return null
	return (
		<Collapsible open={open} onOpenChange={setOpen}>
			<div className="mt-1 flex items-center gap-2">
				{rows.length > 0 ? (
					<CollapsibleTrigger className="flex min-h-11 cursor-pointer items-center gap-1 py-px text-[10.5px] text-muted-foreground hover:opacity-65 md:min-h-0">
						<span>{label}</span>
						<ChevronDown
							size={11}
							className={cn(
								'shrink-0 text-border-strong transition-transform',
								open && 'rotate-180',
							)}
							aria-hidden
						/>
					</CollapsibleTrigger>
				) : null}
				{action ? <div className="ml-auto shrink-0">{action}</div> : null}
			</div>
			<CollapsibleContent>
				<StepList rows={rows} live={live} className="mt-1" />
			</CollapsibleContent>
		</Collapsible>
	)
}

/**
 * The steps as one plain list: an icon, a sentence and a status mark per row. While the turn is
 * live the newest row is the one the agent is on, so it holds ink and bold and the rest are muted.
 * Rows are not tappable and never show a raw tool name.
 */
function StepList({ rows, live, className }: { rows: Row[]; live: boolean; className?: string }) {
	return (
		<ul className={cn('flex list-none flex-col gap-0.5', className)} aria-label="Steps">
			{rows.map((row, index) => {
				const current = live && index === rows.length - 1
				const failed = row.icon === 'error'
				const Icon = STEP_ICONS[row.icon]
				return (
					<li
						key={row.id}
						className={cn(
							'flex items-center gap-2 py-[3px] text-[11.5px] leading-[1.45]',
							current ? 'font-bold text-foreground' : 'text-muted-foreground',
							failed && 'text-error',
						)}
					>
						<Icon size={13} className="shrink-0" aria-hidden />
						<span className="min-w-0 flex-1 text-pretty">{row.sentence}</span>
						{current ? (
							<>
								<Loader2
									size={12}
									className="shrink-0 animate-spin motion-reduce:animate-none"
									aria-hidden
								/>
								<span className="sr-only">in progress</span>
							</>
						) : failed ? (
							<span className="sr-only">failed</span>
						) : (
							<>
								<Check size={12} className="shrink-0 text-success" aria-hidden />
								<span className="sr-only">done</span>
							</>
						)}
					</li>
				)
			})}
		</ul>
	)
}

function Avatar({
	actorId,
	name,
	ring,
	className,
}: {
	actorId: string
	name: string
	ring?: 'pulse' | 'still'
	className?: string
}) {
	const { data: actor } = useActor(actorId)
	return (
		<span
			className={cn(
				'shrink-0 rounded-full',
				ring === 'pulse' && 'ring-2 ring-brand/40 motion-safe:animate-pulse',
				ring === 'still' && 'ring-2 ring-ask-border',
				className,
			)}
		>
			<ActorAvatar id={actorId} name={name} type={actor?.type ?? 'agent'} size="md" />
		</span>
	)
}

/**
 * An agent asked a question and is idle: the card says Waiting for you and carries the question and
 * its options. The ring is still, there is no timer and no Stop. It sits under the question's own
 * message, which hands its options to this card instead of drawing them twice.
 */
export function WaitingCard({
	workspaceId,
	message,
}: {
	workspaceId: string
	message: MessageResponse
}) {
	const question = message.metadata?.question
	if (!question) return null
	const name = message.actorName ?? 'Agent'
	return (
		<div
			className={cn(
				'mt-1 min-w-0 rounded-xl border border-ask-border bg-ask-surface px-3 py-3 md:max-w-[660px]',
			)}
			data-testid="message-activity-waiting"
		>
			<div className="flex items-center gap-2">
				<Avatar actorId={message.actorId} name={name} ring="still" />
				<span className="min-w-0 truncate text-[13px] font-bold text-foreground">{name}</span>
				<output className="ml-auto shrink-0 text-[11px] font-bold text-foreground">
					Waiting for you
				</output>
			</div>
			<QuestionOptions
				conversationId={message.conversationId}
				workspaceId={workspaceId}
				questionMessageId={message.id}
				question={question}
				answered={false}
				threadRootId={message.threadRootId}
			/>
		</div>
	)
}
