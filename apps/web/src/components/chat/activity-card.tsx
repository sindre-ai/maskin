import { type ActivityStep, formatToolInput } from '@/components/agents/session-log-transcript'
import { CutText, QuestionOptions } from '@/components/chat/question-options'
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
import { formatDurationMs } from '@/lib/format-duration'
import { type StepIcon, plainStateLine, plainStepRow, plainTurnSummary } from '@/lib/plain-activity'
import type { TFunction } from 'i18next'
import {
	AlertTriangle,
	Brain,
	Check,
	ChevronDown,
	ChevronRight,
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
import { useTranslation } from 'react-i18next'

interface ActivityCardProps {
	workspaceId: string
	turn: MessageTurnActivity
	/** `block` sits under the message that triggered it with its own avatar; `inline` is the finished line inside a reply. */
	layout?: 'block' | 'inline'
	/** The message that started this turn, so a failed card can ask the agent again. No message, no Try again. */
	retry?: RetryTarget
	/** Several agents can run at once here, so the working row starts with the agent's name. */
	groupChat?: boolean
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
export function ActivityCard({
	workspaceId,
	turn,
	layout = 'block',
	retry,
	groupChat = false,
}: ActivityCardProps) {
	const { t } = useTranslation('chats')
	const { data: actor } = useActor(turn.actorId)
	const name = actor?.name ?? t('activityCard.agent')
	const rows = stepRows(turn.steps)

	if (turn.inProgress) {
		return (
			<WorkingRow
				workspaceId={workspaceId}
				turn={turn}
				name={name}
				rows={rows}
				groupChat={groupChat}
			/>
		)
	}
	if (turn.failed) {
		return (
			<EndedCard
				turn={turn}
				name={name}
				tone="error"
				headline={t('activityCard.couldntFinish', { name })}
				detail={turn.steps[0]?.text || t('activityCard.sessionCouldNotStart')}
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
				headline={t('activityCard.youStopped', { name })}
				detail={t('activityCard.sendAnotherToContinue')}
				workspaceId={workspaceId}
			/>
		)
	}
	if (turn.timedOut) {
		return (
			<EndedCard
				turn={turn}
				name={name}
				detail={t('activityCard.sendAnotherFreshSession')}
				workspaceId={workspaceId}
			/>
		)
	}
	if (turn.interrupted) {
		return (
			<EndedCard
				turn={turn}
				name={name}
				detail={t('activityCard.couldntLoadActivity')}
				workspaceId={workspaceId}
			/>
		)
	}
	if (rows.length === 0) return null
	return (
		<FinishedLine rows={rows} name={name} seconds={turn.seconds} indented={layout === 'block'} />
	)
}

interface Row {
	id: string
	sentence: string
	icon: StepIcon
	/** The tool's own name, after the sentence. */
	tool?: string
	/** What the tool was given, shown when the row is opened. Not set on a step that is no tool call. */
	input?: unknown
}

/** The steps that are agent work, each as a plain sentence. A person's own message is not a step. */
function stepRows(steps: ActivityStep[]): Row[] {
	const rows: Row[] = []
	for (const step of steps) {
		const row = plainStepRow(step)
		if (row)
			rows.push({ id: step.id, ...row, input: step.kind === 'tool_use' ? step.input : undefined })
	}
	return rows
}

/**
 * A running agent, said once: a plain row in the message column with no box. The agent's avatar
 * (it drifts a little while the agent works, never blinks and has no ring), one muted line, Stop
 * at the right edge and a chevron. The line reads "Working · reading files · 41s", and in a group
 * chat the agent's name stands in for "Working" because several agents can run at once. Open
 * steps sit indented under the line, with no border.
 */
function WorkingRow({
	workspaceId,
	turn,
	name,
	rows,
	groupChat,
}: {
	workspaceId: string
	turn: MessageTurnActivity
	name: string
	rows: Row[]
	groupChat: boolean
}) {
	const { t } = useTranslation('chats')
	const stopSession = useStopSession(workspaceId)
	const canWrite = useCanWrite()
	// Only a live turn needs its session row: `startedAt` makes the timer a real number.
	const { data: session } = useSession(turn.sessionId, workspaceId)
	const elapsed = useDuration(session?.startedAt)
	const [open, setOpen] = useState(false)
	const doing = workingDetail(plainStateLine(turn.steps), turn.starting === true, t)
	const line = [groupChat ? name : t('activityCard.working'), doing, elapsed]
		.filter(Boolean)
		.join(' · ')

	return (
		<Collapsible open={open} onOpenChange={setOpen} data-testid="message-activity-live">
			<div className="flex items-center gap-[11px]">
				<Avatar actorId={turn.actorId} name={name} drift />
				<CollapsibleTrigger
					disabled={rows.length === 0}
					aria-label={
						rows.length > 0 ? t('activityCard.stepsCount', { number: rows.length }) : undefined
					}
					className="min-h-11 min-w-0 flex-1 cursor-pointer truncate text-left text-[12.5px] text-muted-foreground disabled:cursor-default md:min-h-7"
				>
					{line}
				</CollapsibleTrigger>
				{/* While the session is still booting there is no process to stop yet: POST
				    /sessions/:id/stop would 400 on `no container`. Hide it until it is live. */}
				{turn.starting ? null : (
					<ViewerTooltip className="inline-flex">
						<Button
							type="button"
							variant="ghost"
							size="sm"
							aria-label={t('activityCard.stopName', { name })}
							className="min-h-11 px-2 text-[11px] font-bold text-muted-foreground hover:bg-transparent hover:text-foreground md:min-h-6"
							onClick={() => {
								trackChatStopClicked({
									session_id: turn.sessionId,
									seconds_running: secondsSince(session?.startedAt),
								})
								stopSession.mutate(turn.sessionId)
							}}
							disabled={stopSession.isPending || !canWrite}
						>
							{t('activityCard.stop')}
						</Button>
					</ViewerTooltip>
				)}
				{rows.length > 0 ? (
					<CollapsibleTrigger
						aria-label={t('activityCard.toggleSteps')}
						className="grid min-h-11 min-w-8 shrink-0 cursor-pointer place-items-center text-muted-foreground hover:opacity-65 md:min-h-7"
					>
						<ChevronDown
							size={14}
							aria-hidden
							className={cn('transition-transform', open && 'rotate-180')}
						/>
					</CollapsibleTrigger>
				) : null}
			</div>
			<CollapsibleContent>
				<StepList rows={rows} live className="mt-1 pl-[39px]" />
			</CollapsibleContent>
			{/* Said only when the state changes, never per step or per second. */}
			<output className="sr-only">{t('activityCard.isOnIt', { name })}</output>
		</Collapsible>
	)
}

/** "Reading files" becomes "reading files" in the line; a bare "Working" says nothing more than the line already does. */
function workingDetail(stateLine: string, starting: boolean, t: TFunction): string | null {
	if (starting) return t('activityCard.starting')
	if (stateLine === 'Working') return null
	return stateLine.charAt(0).toLowerCase() + stateLine.slice(1)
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
	const { t } = useTranslation('chats')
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
								'min-w-0 break-words text-[14px] font-bold',
								failed ? 'text-error' : 'text-foreground',
							)}
						>
							{headline}
						</p>
					) : null}
				</div>
				<p
					role={headline ? undefined : 'status'}
					className={cn('break-words text-[12px] text-muted-foreground', headline && 'mt-0.5')}
				>
					{detail}
				</p>
				<StepsRow
					rows={rows}
					live={false}
					label={t('activityCard.stepsCount', { number: rows.length })}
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
	const { t } = useTranslation('chats')
	const canWrite = useCanWrite()
	const retryMessage = useRetryMessage(retry.conversationId, workspaceId)
	return (
		<ViewerTooltip className="inline-flex min-w-0 max-w-full">
			<Button
				type="button"
				variant="outline"
				size="sm"
				aria-label={t('activityCard.tryNameAgain', { name })}
				className="min-h-11 min-w-0 max-w-full whitespace-normal md:min-h-8"
				disabled={retryMessage.isPending || !canWrite}
				onClick={() =>
					retryMessage.mutate(
						{ messageId: retry.messageId, agentId },
						{ onSuccess: retry.onRetried },
					)
				}
			>
				<RotateCcw aria-hidden />
				<span className="min-w-0 truncate">{t('activityCard.tryAgain')}</span>
			</Button>
		</ViewerTooltip>
	)
}

/**
 * A finished turn: one quiet line under the reply, a small icon, a plain summary ("Looked up 2
 * things"), how long it took when the turn's start and end are known, and a chevron. Opening it
 * lists what the agent did, one plain sentence per step with the tool's own name at the right.
 */
function FinishedLine({
	rows,
	name,
	seconds,
	indented,
}: {
	rows: Row[]
	name: string
	seconds?: number
	indented: boolean
}) {
	const { t } = useTranslation('chats')
	const [open, setOpen] = useState(false)
	const summary = plainTurnSummary(rows.map((row) => row.icon)) ?? t('activityCard.worked')
	// A turn under a second has no time worth saying.
	const line =
		seconds === undefined || seconds < 1
			? summary
			: `${summary} · ${formatDurationMs(seconds * 1000)}`
	return (
		<Collapsible
			open={open}
			onOpenChange={setOpen}
			className={cn('min-w-0', indented && 'pl-[39px]')}
			data-testid="message-activity-done"
		>
			<CollapsibleTrigger
				className="flex min-h-11 w-full max-w-full cursor-pointer items-center gap-1.5 rounded-sm py-px text-left text-[11.5px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
				aria-label={t('activityCard.toggleNameSteps', { name })}
			>
				<ListChecks size={12} className="shrink-0" aria-hidden />
				<span className="min-w-0 truncate">{line}</span>
				<ChevronRight
					size={11}
					className={cn(
						'shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none',
						open && 'rotate-90',
					)}
					aria-hidden
				/>
			</CollapsibleTrigger>
			<CollapsibleContent>
				<StepList
					rows={rows}
					live={false}
					toolAtEnd
					className="mt-1.5 ml-0.5 max-h-56 overflow-y-auto"
				/>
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
			<div className="mt-1 flex flex-wrap items-center gap-2">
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
				{action ? <div className="ml-auto min-w-0 max-w-full">{action}</div> : null}
			</div>
			<CollapsibleContent>
				<StepList rows={rows} live={live} className="mt-1" />
			</CollapsibleContent>
		</Collapsible>
	)
}

/**
 * The steps as one plain list: an icon, a sentence, the tool's own name in mono and a status mark
 * per row. While the turn is live the newest row is the one the agent is on, so it holds ink and
 * bold and the rest are muted. A tool call opens on a tap to show what it was given (no results).
 */
function StepList({
	rows,
	live,
	toolAtEnd = false,
	className,
}: {
	rows: Row[]
	live: boolean
	/** The finished turn's list puts the tool name in mono at the right edge, with no done marks. */
	toolAtEnd?: boolean
	className?: string
}) {
	const { t } = useTranslation('chats')
	return (
		<ul
			className={cn('flex list-none flex-col gap-0.5', className)}
			aria-label={t('activityCard.steps')}
		>
			{rows.map((row, index) => (
				<StepItem
					key={row.id}
					row={row}
					current={live && index === rows.length - 1}
					toolAtEnd={toolAtEnd}
				/>
			))}
		</ul>
	)
}

function StepItem({ row, current, toolAtEnd }: { row: Row; current: boolean; toolAtEnd: boolean }) {
	const { t } = useTranslation('chats')
	const [open, setOpen] = useState(false)
	const failed = row.icon === 'error'
	const Icon = STEP_ICONS[row.icon]
	const openable = row.tool !== undefined && row.input !== undefined && row.input !== null
	const face = (
		<>
			<Icon size={13} className="shrink-0" aria-hidden />
			<span className="min-w-0 flex-1 text-pretty">
				{row.sentence}
				{row.tool && !toolAtEnd ? (
					<span className="ml-2 font-mono text-[11px] font-normal text-muted-foreground">
						{row.tool}
					</span>
				) : null}
			</span>
			{row.tool && toolAtEnd ? (
				<span className="ml-2 max-w-[45%] shrink-0 truncate font-mono text-[11px] font-normal text-muted-foreground">
					{row.tool}
				</span>
			) : null}
			{current ? (
				<>
					<Loader2
						size={12}
						className="shrink-0 animate-spin motion-reduce:animate-none"
						aria-hidden
					/>
					<span className="sr-only">{t('activityCard.inProgress')}</span>
				</>
			) : failed ? (
				<span className="sr-only">{t('activityCard.failed')}</span>
			) : toolAtEnd ? (
				<span className="sr-only">{t('activityCard.done')}</span>
			) : (
				<>
					<Check size={12} className="shrink-0 text-success" aria-hidden />
					<span className="sr-only">{t('activityCard.done')}</span>
				</>
			)}
		</>
	)
	const rowClass = cn(
		'flex w-full items-center gap-2 py-[3px] text-left text-[11.5px] leading-[1.45]',
		current ? 'font-bold text-foreground' : 'text-muted-foreground',
		failed && 'text-error',
	)
	return (
		<li>
			{openable ? (
				<button
					type="button"
					aria-expanded={open}
					aria-label={t('activityCard.stepAriaLabel', { sentence: row.sentence, tool: row.tool })}
					onClick={() => setOpen((value) => !value)}
					className={cn(rowClass, 'cursor-pointer hover:opacity-65')}
				>
					{face}
				</button>
			) : (
				<div className={rowClass}>{face}</div>
			)}
			{open ? (
				<div className="mt-0.5 mb-1 ml-[21px]" data-testid="step-input">
					<p className="font-mono text-[11px] text-muted-foreground">{row.tool}</p>
					<CutText
						text={formatToolInput(row.input)}
						lines={6}
						className="font-mono text-[11px] leading-[1.45] text-muted-foreground"
					/>
				</div>
			) : null}
		</li>
	)
}

/**
 * The agent's avatar with no ring and no label. `drift` is the working row's only motion: a slow
 * 1.5px rise and fall while the agent works (still under reduced motion).
 */
function Avatar({
	actorId,
	name,
	drift = false,
	className,
}: {
	actorId: string
	name: string
	drift?: boolean
	className?: string
}) {
	const { data: actor } = useActor(actorId)
	return (
		<span
			className={cn(
				'shrink-0 rounded-full',
				drift && 'animate-working-drift motion-reduce:animate-none',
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
	docked = false,
}: {
	workspaceId: string
	message: MessageResponse
	/** Under the words of its own turn: no avatar or name (the words carry them), only "Waiting for you". */
	docked?: boolean
}) {
	const { t } = useTranslation('chats')
	const question = message.metadata?.question
	if (!question) return null
	const name = message.actorName ?? t('activityCard.agent')
	return (
		<div
			className={cn(
				'min-w-0 rounded-xl bg-secondary px-3 py-3 md:max-w-[660px]',
				docked ? 'mt-2' : 'mt-1',
			)}
			data-testid="message-activity-waiting"
		>
			{docked ? (
				<output className="block text-left text-[11px] font-bold text-foreground">
					{t('activityCard.waitingForYou')}
				</output>
			) : (
				<div className="flex items-center gap-2">
					<Avatar actorId={message.actorId} name={name} />
					<span className="min-w-0 truncate text-[13px] font-bold text-foreground">{name}</span>
					<output className="ml-auto shrink-0 text-[11px] font-bold text-foreground">
						{t('activityCard.waitingForYou')}
					</output>
				</div>
			)}
			<QuestionOptions
				conversationId={message.conversationId}
				workspaceId={workspaceId}
				questionMessageId={message.id}
				question={question}
				answered={false}
				threadRootId={message.threadRootId}
				onSoftCard
			/>
		</div>
	)
}
