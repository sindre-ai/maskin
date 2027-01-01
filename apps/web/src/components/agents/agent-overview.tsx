import { AgentSectionHeading } from '@/components/agents/agent-section-heading'
import { AgentSessionsSection } from '@/components/agents/agent-sessions-section'
import { RelativeTime } from '@/components/shared/relative-time'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useCanWrite } from '@/hooks/use-can-write'
import { useDuration } from '@/hooks/use-duration'
import { useObject } from '@/hooks/use-objects'
import { useActiveWorkspaceSessions, useActorSessions, useStopSession } from '@/hooks/use-sessions'
import { useTriggerSummaries } from '@/hooks/use-triggers'
import { deriveAgentWorkload, describeQueue, describeStepAge } from '@/lib/agent-detail'
import type { ActorResponse, SessionResponse } from '@/lib/api'
import { formatDurationCoarse } from '@/lib/format-duration'
import i18n from '@/lib/i18n'
import { backgroundTitle, buildBackgroundThreads } from '@/lib/session-thread'
import { useWorkspace } from '@/lib/workspace-context'
import { Link } from '@tanstack/react-router'
import { ExternalLink } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

/** Queued rows shown before "Show all N queued". */
const QUEUED_PREVIEW = 5
/** Recent rows drawn on first paint, and added by each Load more. */
const RECENT_PAGE = 25
/** Recent rows drawn before the sections list on a phone. */
const RECENT_BEFORE_NAV = 5

/** What a session is called: its trigger's name, else the first line of its prompt. */
function sessionTitle(session: SessionResponse | undefined, triggerNames: Map<string, string>) {
	if (!session) return i18n.t('agents:agentOverview.run')
	return backgroundTitle(
		session.triggerId ? triggerNames.get(session.triggerId) : undefined,
		session.actionPrompt ?? '',
	)
}

/** The item a run started from, as a link, or the trigger name as plain text when there is none. */
function RunSubject({
	session,
	triggerNames,
}: {
	session: SessionResponse | undefined
	triggerNames: Map<string, string>
}) {
	const { t } = useTranslation('agents')
	const { workspaceId } = useWorkspace()
	const objectId = session?.initiatedFromObjectId ?? null
	const { data: object } = useObject(objectId ?? '', { enabled: !!objectId })

	if (objectId && object) {
		return (
			<span className="flex min-w-0 items-center gap-2">
				<Link
					to="/$workspaceId/objects/$objectId"
					params={{ workspaceId, objectId }}
					className="min-w-0 truncate rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					{object.title}
				</Link>
				<span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-semibold capitalize text-muted-foreground">
					{object.type}
				</span>
			</span>
		)
	}
	return (
		<span className="flex min-w-0 items-center gap-2">
			<span className="min-w-0 truncate">{sessionTitle(session, triggerNames)}</span>
			{!objectId && (
				<span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-semibold text-muted-foreground">
					{session?.triggerId ? t('agentOverview.trigger') : t('agentOverview.run')}
				</span>
			)}
		</span>
	)
}

/** One run in progress: "Working on <item>", how long it has run and when it last took a step. */
function NowRow({
	activeId,
	startedAt,
	session,
	triggerNames,
	onWatch,
}: {
	activeId: string
	startedAt: string | null
	session: SessionResponse | undefined
	triggerNames: Map<string, string>
	onWatch: () => void
}) {
	const { t } = useTranslation('agents')
	const { workspaceId } = useWorkspace()
	const stop = useStopSession(workspaceId)
	const canWrite = useCanWrite()
	const duration = useDuration(startedAt ?? session?.startedAt, formatDurationCoarse)
	const stepAge = describeStepAge(session?.last_step_at)

	return (
		<div className="flex flex-col gap-2 sm:flex-row sm:items-center" data-testid="agent-now-row">
			<div className="flex min-w-0 flex-1 items-start gap-3">
				<span aria-hidden className="mt-2 size-2 shrink-0 animate-pulse rounded-full bg-success" />
				<div className="flex min-w-0 flex-col gap-0.5">
					<span className="flex min-w-0 gap-1.5 text-base font-semibold text-foreground">
						<span className="shrink-0">{t('agentOverview.workingOn')}</span>
						<RunSubject session={session} triggerNames={triggerNames} />
					</span>
					<span className="text-[13px] text-muted-foreground">
						{duration ? t('agentOverview.runningFor', { duration }) : t('agentOverview.running')}
						{stepAge && ` · ${t('agentOverview.lastStep', { age: stepAge })}`}
					</span>
				</div>
			</div>
			<div className="flex shrink-0 items-center gap-1 pl-5 sm:pl-0">
				<Button
					size="sm"
					variant="ghost"
					className="h-[30px] px-3 text-sm font-semibold text-brand hover:bg-transparent hover:text-brand-hover"
					onClick={onWatch}
				>
					{t('agentOverview.watch')}
				</Button>
				<ViewerTooltip>
					<Button
						size="sm"
						variant="ghost"
						className="h-[30px] px-3 text-sm font-semibold text-muted-foreground hover:bg-transparent hover:text-foreground"
						onClick={() => stop.mutate(activeId)}
						disabled={stop.isPending || !canWrite}
					>
						{stop.isPending ? t('agentOverview.stopping') : t('agentOverview.stop')}
					</Button>
				</ViewerTooltip>
			</div>
		</div>
	)
}

/** A run that stopped to ask the person something. It holds no slot, so it is not in the queue. */
function WaitingRow({
	session,
	triggerNames,
	onAnswer,
}: {
	session: SessionResponse
	triggerNames: Map<string, string>
	onAnswer: () => void
}) {
	const { t } = useTranslation('agents')
	const stepAge = describeStepAge(session.updatedAt)
	return (
		<div
			className="flex flex-col gap-2 sm:flex-row sm:items-center"
			data-testid="agent-waiting-row"
		>
			<div className="flex min-w-0 flex-1 items-start gap-3">
				<span aria-hidden className="mt-2 size-2 shrink-0 rounded-full bg-warning" />
				<div className="flex min-w-0 flex-col gap-0.5">
					<span className="flex min-w-0 gap-1.5 text-base font-semibold text-warning">
						<span className="shrink-0">{t('agentOverview.waitingOnYouIn')}</span>
						<RunSubject session={session} triggerNames={triggerNames} />
					</span>
					<span className="text-[13px] text-muted-foreground">
						{t('agentOverview.asked')}{' '}
						<RelativeTime date={session.updatedAt ?? session.createdAt} />
						{stepAge && ` · ${t('agentOverview.lastStep', { age: stepAge })}`}
					</span>
				</div>
			</div>
			<div className="shrink-0 pl-5 sm:pl-0">
				<Button
					size="sm"
					className="h-[30px] rounded-full px-4 text-[13px] font-semibold"
					onClick={onAnswer}
				>
					{t('agentOverview.answer')}
				</Button>
			</div>
		</div>
	)
}

/**
 * The simpler agent page's first tab: what the agent is working on (one row per run), how many runs
 * wait for a slot (the next five), then the recent runs with Load more. The live and queued parts
 * read the active-sessions request the Agents list already makes, filtered to this agent, never the
 * history list. Recent reads the history, so it fills in after them.
 */
export function AgentOverview({
	agent,
	openId,
	onOpenIdChange,
	onOpenRun,
	sectionsList,
}: {
	agent: ActorResponse
	openId: string | null
	onOpenIdChange: (id: string | null) => void
	/** Opens the run in the side panel, through its thread. */
	onOpenRun: (sessionId: string) => void
	/** The phone's list of the other tabs, drawn after the first Recent rows. */
	sectionsList: React.ReactNode
}) {
	const { t } = useTranslation('agents')
	const { workspaceId } = useWorkspace()
	const {
		data: active,
		isPending: activePending,
		isError: activeError,
	} = useActiveWorkspaceSessions(workspaceId)
	const { data: history } = useActorSessions(agent.id, workspaceId)
	const { data: triggers } = useTriggerSummaries(workspaceId)
	const [showAllQueued, setShowAllQueued] = useState(false)

	const triggerNames = useMemo(
		() => new Map((triggers ?? []).map((trigger) => [trigger.id, trigger.name])),
		[triggers],
	)
	const byId = useMemo(() => new Map((history ?? []).map((s) => [s.id, s])), [history])
	const workload = useMemo(() => deriveAgentWorkload(active, agent.id), [active, agent.id])
	// Newest run that is waiting on the person, if any. Not in the active request: it holds no slot.
	const waiting = useMemo(
		() =>
			buildBackgroundThreads(history ?? [], agent.name).find(
				(thread) => thread.status === 'waiting_for_input',
			),
		[history, agent.name],
	)
	const waitingSession = waiting ? byId.get(waiting.id) : undefined

	const queuedShown = showAllQueued ? workload.queued : workload.queued.slice(0, QUEUED_PREVIEW)
	const oldestQueued = workload.queued[0] ? byId.get(workload.queued[0].id) : undefined
	const idle = workload.running.length === 0 && !waitingSession

	return (
		<div className="flex flex-col gap-6">
			<section
				aria-label={t('agentOverview.doingAria', { name: agent.name })}
				className="flex flex-col gap-3 px-1 leading-tight"
			>
				{activePending ? (
					<output className="flex flex-col gap-2" aria-label={t('agentOverview.loadingAria')}>
						<Skeleton className="h-5 w-64" />
						<Skeleton className="h-4 w-40" />
					</output>
				) : activeError ? (
					<p role="alert" className="text-[15px] text-muted-foreground">
						{t('agentOverview.loadFailed', { name: agent.name })}
					</p>
				) : (
					<>
						{workload.running.map((row) => (
							<NowRow
								key={row.id}
								activeId={row.id}
								startedAt={row.startedAt}
								session={byId.get(row.id)}
								triggerNames={triggerNames}
								onWatch={() => onOpenRun(row.id)}
							/>
						))}
						{waitingSession && (
							<WaitingRow
								session={waitingSession}
								triggerNames={triggerNames}
								onAnswer={() => onOpenRun(waitingSession.id)}
							/>
						)}
						{idle && (
							<p className="text-base font-semibold text-foreground">
								{workload.queued.length > 0
									? t('agentOverview.nothingRunning')
									: t('agentOverview.idle')}
							</p>
						)}
						<p className="text-[13px] text-muted-foreground">
							{describeQueue(workload.queued.length)}
							{oldestQueued?.createdAt && workload.queued.length > 0 && (
								<>
									{` · ${t('agentOverview.oldest')} `}
									<RelativeTime date={oldestQueued.createdAt} compact />
								</>
							)}
						</p>
					</>
				)}
			</section>

			{workload.queued.length > 0 && (
				<section aria-labelledby="agent-queued-heading" className="flex flex-col gap-2.5">
					<AgentSectionHeading id="agent-queued-heading" title={t('agentOverview.queued')} />
					<ol className="flex flex-col border-t border-border">
						{queuedShown.map((row, index) => {
							const session = byId.get(row.id)
							return (
								<li
									key={row.id}
									className="flex items-center gap-3.5 border-b border-border px-1 py-2.5 leading-snug"
								>
									<span className="w-5 shrink-0 text-right text-[13px] tabular-nums text-muted-foreground">
										{index + 1}
									</span>
									<span className="flex min-w-0 flex-1 flex-col gap-0.5">
										<span className="truncate text-[15px] font-semibold text-foreground">
											{sessionTitle(session, triggerNames)}
										</span>
										{session?.createdAt && (
											<span className="text-[13px] text-muted-foreground">
												{t('agentOverview.waiting')}{' '}
												<RelativeTime date={session.createdAt} compact />
											</span>
										)}
									</span>
									{session?.initiatedFromObjectId && (
										<Link
											to="/$workspaceId/objects/$objectId"
											params={{ workspaceId, objectId: session.initiatedFromObjectId }}
											aria-label={t('agentOverview.openItemBehind', {
												title: sessionTitle(session, triggerNames),
											})}
											className="shrink-0 rounded-sm p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
										>
											<ExternalLink size={14} aria-hidden />
										</Link>
									)}
								</li>
							)
						})}
					</ol>
					{workload.queued.length > QUEUED_PREVIEW && (
						<Button
							variant="ghost"
							size="sm"
							className="h-7 self-start px-2 text-[13px] font-semibold text-muted-foreground"
							aria-expanded={showAllQueued}
							onClick={() => setShowAllQueued((v) => !v)}
						>
							{showAllQueued
								? t('agentOverview.showFewer')
								: t('agentOverview.showAll', { count: workload.queued.length })}
						</Button>
					)}
				</section>
			)}

			<AgentSessionsSection
				agent={agent}
				openId={openId}
				onOpenIdChange={onOpenIdChange}
				recent={{
					pageSize: RECENT_PAGE,
					interlude: { after: RECENT_BEFORE_NAV, node: sectionsList },
				}}
			/>
		</div>
	)
}
