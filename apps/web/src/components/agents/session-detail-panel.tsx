import { AgentOutput } from '@/components/shared/agent-output'
import { ObjectReference } from '@/components/shared/object-reference'
import { TypeBadge } from '@/components/shared/type-badge'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { useCanWrite } from '@/hooks/use-can-write'
import { useSessionAffectedObjects } from '@/hooks/use-events'
import { useCreateSession, useSessionLogs } from '@/hooks/use-sessions'
import { trackEvent } from '@/lib/analytics'
import type { SessionLogResponse, SessionResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { formatSize } from '@/lib/file-utils'
import { formatDurationBetween } from '@/lib/format-duration'
import { toastSessionCreateError } from '@/lib/session-errors'
import { useIsEnterpriseWorkspace } from '@/lib/workspace-context'
import { Link, useNavigate } from '@tanstack/react-router'
import {
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Clock,
	ExternalLink,
	FileText,
	MinusCircle,
	PauseCircle,
	Terminal,
	XCircle,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RelativeTime } from '../shared/relative-time'
import { Button } from '../ui/button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet'
import { Spinner } from '../ui/spinner'
import {
	SessionLogTranscript,
	getSessionResultDisplay,
	isSessionIdleAwaitingInput,
} from './session-log-transcript'

export interface FailureReason {
	provider: string
	reason_code: string
	human_message: string
	http_status: number | null
	reset_at: string | null
	verbatim_output: string | null
}

export function parseFailureReason(result: Record<string, unknown> | null): FailureReason | null {
	if (!result) return null
	const fr = result.failure_reason
	if (!fr || typeof fr !== 'object') return null
	const obj = fr as Record<string, unknown>
	if (typeof obj.provider !== 'string' || typeof obj.reason_code !== 'string') return null
	return {
		provider: obj.provider,
		reason_code: obj.reason_code,
		human_message: typeof obj.human_message === 'string' ? obj.human_message : '',
		http_status: typeof obj.http_status === 'number' ? obj.http_status : null,
		reset_at: typeof obj.reset_at === 'string' ? obj.reset_at : null,
		verbatim_output: typeof obj.verbatim_output === 'string' ? obj.verbatim_output : null,
	}
}

const TOP_UP_URLS: Record<string, string> = {
	anthropic: 'https://console.anthropic.com/settings/plans',
	openrouter: 'https://openrouter.ai/credits',
}

const PROVIDER_LABELS: Record<string, string> = {
	anthropic: 'Anthropic',
	openrouter: 'OpenRouter',
	'claude-code': 'Claude Code',
	maskin: 'Maskin',
}

// Reason codes that show the recovery row (credit depletion + temporary quota limits).
// Matches the codes emitted by credit-classifier.ts. The codes in RECOVERY_BY_CODE
// get their own card and are not listed here.
const CREDIT_REASON_CODES = new Set([
	'billing_error',
	'insufficient_credits',
	'opus_limit',
	'max_plan_rate_limit',
	'server_rate_limit',
	'request_rejected_429',
])

// Codes that require topping up credits (subset of CREDIT_REASON_CODES).
// max_plan_rate_limit is excluded — it's a temporary rate limit, not credit depletion.
const TOPUP_REASON_CODES = new Set(['billing_error', 'insufficient_credits', 'opus_limit'])

// Where on the Keys page a recovery button lands (ids set in settings/keys.tsx).
type KeysSection = 'claude-subscriptions' | 'llm-api-keys'

interface RecoveryEntry {
	// Shown to workspaces with the Keys page, who can fix it themselves.
	title: string
	sentence: string
	button: string
	section: KeysSection
	// credit_balance_low also offers the Anthropic plans page.
	topUp?: boolean
	// Shown to workspaces without the Keys page, where Maskin's own credentials failed.
	ours: { title: string; sentence: string }
}

// Title, sentence and button are keys in the agents namespace, resolved when the card renders.
const PAUSED_OUR_SIDE = {
	title: 'sessionDetail.recovery.pausedTitle',
	sentence: 'sessionDetail.recovery.pausedSentence',
}

const LOGIN_EXPIRED: RecoveryEntry = {
	title: 'sessionDetail.recovery.loginExpiredTitle',
	sentence: 'sessionDetail.recovery.loginExpiredSentence',
	button: 'sessionDetail.recovery.loginExpiredButton',
	section: 'claude-subscriptions',
	ours: PAUSED_OUR_SIDE,
}

const LIMIT_REACHED = {
	title: 'sessionDetail.recovery.limitTitle',
	sentence: 'sessionDetail.recovery.limitSentence',
	button: 'sessionDetail.recovery.limitButton',
	section: 'claude-subscriptions' as const,
	ours: PAUSED_OUR_SIDE,
}

// Replaces the stored message for these codes, so sessions that ended before the
// copy changed read the same as new ones.
const RECOVERY_BY_CODE: Record<string, RecoveryEntry> = {
	oauth_expired: LOGIN_EXPIRED,
	oauth_revoked: LOGIN_EXPIRED,
	not_logged_in: {
		title: 'sessionDetail.recovery.notConnectedTitle',
		sentence: 'sessionDetail.recovery.notConnectedSentence',
		button: 'sessionDetail.recovery.notConnectedButton',
		section: 'claude-subscriptions',
		ours: PAUSED_OUR_SIDE,
	},
	invalid_api_key: {
		title: 'sessionDetail.recovery.keyRejectedTitle',
		sentence: 'sessionDetail.recovery.keyRejectedSentence',
		button: 'sessionDetail.recovery.keyRejectedButton',
		section: 'llm-api-keys',
		ours: PAUSED_OUR_SIDE,
	},
	session_limit: LIMIT_REACHED,
	weekly_limit: LIMIT_REACHED,
	credit_balance_low: {
		title: 'sessionDetail.recovery.creditLowTitle',
		sentence: 'sessionDetail.recovery.creditLowSentence',
		button: 'sessionDetail.recovery.creditLowButton',
		section: 'llm-api-keys',
		topUp: true,
		ours: PAUSED_OUR_SIDE,
	},
}

const PLAN_CAP_COPY = {
	title: 'sessionDetail.recovery.planCapTitle',
	sentence: 'sessionDetail.recovery.planCapSentence',
}

// The session was deliberately stopped by the plan-budget watchdog, not a
// provider failure — recovery is buying usage credits or upgrading.
const BUDGET_REASON_CODES = new Set(['plan_cap_exceeded'])

export function FailureCard({
	failureReason,
	workspaceId,
}: { failureReason: FailureReason; workspaceId: string }) {
	const { t } = useTranslation('agents')
	const [showVerbatim, setShowVerbatim] = useState(false)
	const topUpUrl = TOP_UP_URLS[failureReason.provider]
	const isCredit = CREDIT_REASON_CODES.has(failureReason.reason_code)
	const isTopUp = TOPUP_REASON_CODES.has(failureReason.reason_code)
	const isBudget = BUDGET_REASON_CODES.has(failureReason.reason_code)
	const isOpenRouter = failureReason.provider === 'openrouter'
	const providerLabel =
		PROVIDER_LABELS[failureReason.provider] ??
		failureReason.provider.charAt(0).toUpperCase() + failureReason.provider.slice(1)
	const hasKeysPage = useIsEnterpriseWorkspace()
	// not_logged_in from Maskin's own pre-flight keeps its stored message: it also
	// covers a network blip and an unreadable saved key, which need different words.
	const isPreflightLogin =
		failureReason.reason_code === 'not_logged_in' && failureReason.provider === 'maskin'
	const recovery = isPreflightLogin ? undefined : RECOVERY_BY_CODE[failureReason.reason_code]
	const copy = recovery
		? hasKeysPage
			? recovery
			: recovery.ours
		: isBudget
			? PLAN_CAP_COPY
			: undefined

	return (
		<div className="rounded-md border border-warning/30 bg-warning/5 px-3 py-3 space-y-2">
			{copy ? (
				<>
					<p className="text-sm font-bold text-warning">{t(copy.title)}</p>
					<p className="text-sm text-foreground">{t(copy.sentence)}</p>
				</>
			) : (
				<p className="text-sm font-bold text-warning">
					{t('sessionDetail.providerMessage', {
						provider: providerLabel,
						message: failureReason.human_message,
					})}
				</p>
			)}
			<div className="flex flex-wrap items-center gap-1.5">
				<span className="inline-flex items-center text-xs px-1.5 py-0.5 rounded-md bg-warning/10 text-warning border border-warning/20">
					{failureReason.provider}
				</span>
				<span className="inline-flex items-center text-xs px-1.5 py-0.5 rounded-md bg-muted text-muted-foreground">
					{failureReason.reason_code}
				</span>
				{failureReason.http_status !== null && (
					<span className="inline-flex items-center text-xs px-1.5 py-0.5 rounded-md bg-muted text-muted-foreground">
						HTTP {failureReason.http_status}
					</span>
				)}
				{failureReason.reset_at && (
					<span className="inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded-md bg-warning/10 text-warning border border-warning/20">
						<Clock size={10} />
						{t('sessionDetail.resets')} <RelativeTime date={failureReason.reset_at} />
					</span>
				)}
			</div>
			{isCredit && (
				<div className="flex flex-wrap items-center gap-2">
					{isTopUp && topUpUrl && (
						<Button size="sm" asChild>
							<a href={topUpUrl} target="_blank" rel="noreferrer">
								{t('sessionDetail.topUp', { provider: providerLabel })}
								<ExternalLink size={12} className="ml-1" />
							</a>
						</Button>
					)}
					{isTopUp && !isOpenRouter && (
						<Button size="sm" variant="outline" asChild>
							<Link to="/$workspaceId/settings/keys" params={{ workspaceId }}>
								{t('sessionDetail.switchToOpenRouter')}
							</Link>
						</Button>
					)}
					<span className="inline-flex items-center text-xs px-2 py-1 rounded-md bg-muted text-muted-foreground">
						{t('sessionDetail.wait')}
					</span>
				</div>
			)}
			{recovery && hasKeysPage && (
				<div className="flex flex-wrap items-center gap-2">
					<Button size="sm" asChild>
						<Link to="/$workspaceId/settings/keys" params={{ workspaceId }} hash={recovery.section}>
							{t(recovery.button)}
						</Link>
					</Button>
					{recovery.topUp && (
						<Button size="sm" variant="outline" asChild>
							<a href={TOP_UP_URLS.anthropic} target="_blank" rel="noreferrer">
								{t('sessionDetail.topUpOnAnthropic')}
								<ExternalLink size={12} className="ml-1" />
							</a>
						</Button>
					)}
				</div>
			)}
			{isPreflightLogin && (
				<div className="flex flex-wrap items-center gap-2">
					<Button size="sm" asChild>
						{hasKeysPage ? (
							<Link
								to="/$workspaceId/settings/keys"
								params={{ workspaceId }}
								hash="claude-subscriptions"
							>
								{t('sessionDetail.recovery.notConnectedButton')}
							</Link>
						) : (
							<Link to="/$workspaceId/settings/billing" params={{ workspaceId }}>
								{t('sessionDetail.viewPlanAndUsage')}
							</Link>
						)}
					</Button>
				</div>
			)}
			{isBudget && (
				<div className="flex flex-wrap items-center gap-2">
					<Button size="sm" asChild>
						<Link to="/$workspaceId/settings/billing" params={{ workspaceId }}>
							{t('sessionErrors.goToBilling')}
						</Link>
					</Button>
				</div>
			)}
			{failureReason.verbatim_output && (
				<div>
					<button
						type="button"
						className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
						onClick={() => setShowVerbatim((v) => !v)}
					>
						{showVerbatim ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
						{t('sessionDetail.providerOutput')}
					</button>
					{showVerbatim && (
						<pre className="mt-1 text-xs font-mono text-muted-foreground bg-muted/30 rounded p-2 whitespace-pre-wrap overflow-auto max-h-40">
							{failureReason.verbatim_output}
						</pre>
					)}
				</div>
			)}
		</div>
	)
}

interface SessionDetailPanelProps {
	session: SessionResponse | null
	workspaceId: string
	open: boolean
	onOpenChange: (open: boolean) => void
}

function SessionStatusBadge({ status }: { status: string }) {
	const { t } = useTranslation('agents')
	// Bucketing matches AgentSessionsSection.deriveState so the pill on the agent
	// page and the pill in this detail sheet render the same label for the same
	// session: Running for running and snapshotting, Queued for pending, queued
	// and starting (see deriveAgentDisplay). Running takes the same in_progress
	// plate as the agent pill.
	const config: Record<string, { icon: React.ElementType; label: string; className: string }> = {
		completed: {
			icon: CheckCircle2,
			label: t('sessionDetail.status.completed'),
			className: 'bg-status-completed-bg text-status-completed-text',
		},
		failed: {
			icon: XCircle,
			label: t('sessionDetail.status.failed'),
			className: 'bg-status-failed-bg text-status-failed-text',
		},
		timeout: {
			icon: Clock,
			label: t('sessionDetail.status.timedOut'),
			className: 'bg-status-failed-bg text-status-failed-text',
		},
		running: {
			icon: Spinner,
			label: t('sessionDetail.status.running'),
			className: 'bg-status-in_progress-bg text-status-in_progress-text',
		},
		starting: {
			icon: Clock,
			label: t('sessionDetail.status.queued'),
			className: 'bg-status-todo-bg text-status-todo-text',
		},
		pending: {
			icon: Clock,
			label: t('sessionDetail.status.queued'),
			className: 'bg-status-todo-bg text-status-todo-text',
		},
		queued: {
			icon: Clock,
			label: t('sessionDetail.status.queued'),
			className: 'bg-status-todo-bg text-status-todo-text',
		},
		snapshotting: {
			icon: Spinner,
			label: t('sessionDetail.status.running'),
			className: 'bg-status-in_progress-bg text-status-in_progress-text',
		},
		waiting_for_input: {
			icon: Clock,
			label: t('sessionDetail.status.waiting'),
			className: 'bg-muted text-muted-foreground',
		},
		paused: {
			icon: Clock,
			label: t('sessionDetail.status.paused'),
			className: 'bg-status-paused-bg text-status-paused-text',
		},
		idle: {
			icon: PauseCircle,
			label: t('sessionDetail.status.idle'),
			className: 'bg-muted text-muted-foreground',
		},
	}

	const {
		icon: Icon,
		label,
		className,
	} = config[status] ?? {
		icon: MinusCircle,
		label: status,
		className: 'bg-muted text-muted-foreground',
	}

	return (
		<span
			className={cn(
				'inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium',
				className,
			)}
		>
			<Icon size={12} />
			{label}
		</span>
	)
}

function ExpandableTitle({ text }: { text: string }) {
	const [expanded, setExpanded] = useState(false)
	const isLong = text.length > 120
	if (!isLong) {
		return <span>{text}</span>
	}
	return (
		<button
			type="button"
			onClick={() => setExpanded((v) => !v)}
			className="text-left w-full flex items-start gap-1.5 cursor-pointer group"
			aria-expanded={expanded}
		>
			<span className="mt-0.5 shrink-0 text-muted-foreground group-hover:text-muted-foreground">
				{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
			</span>
			<span className={cn('flex-1 min-w-0 break-words', !expanded && 'line-clamp-2')}>{text}</span>
		</button>
	)
}

function RawLogsView({ logs }: { logs: SessionLogResponse[] }) {
	const { t } = useTranslation('agents')
	if (logs.length === 0) {
		return (
			<p className="text-sm text-muted-foreground py-4 text-center">{t('transcript.noLogs')}</p>
		)
	}
	return (
		<div className="rounded-md border border-border bg-secondary/30 overflow-hidden">
			<div className="max-h-[60vh] overflow-y-auto">
				<pre className="text-xs font-mono p-3 whitespace-pre-wrap break-words">
					{logs.map((log) => (
						<div
							key={log.id}
							className={cn(
								'py-0.5',
								log.stream === 'stderr' && 'text-error',
								log.stream === 'system' && 'text-muted-foreground italic',
							)}
						>
							{log.content}
						</div>
					))}
				</pre>
			</div>
		</div>
	)
}

type LogView = 'transcript' | 'raw'

const RESTARTABLE_STATUSES = new Set(['failed', 'timeout', 'completed', 'user_stopped'])

function RestartSessionButton({
	session,
	workspaceId,
}: { session: SessionResponse; workspaceId: string }) {
	const createSession = useCreateSession(workspaceId)
	const canWrite = useCanWrite()
	const navigate = useNavigate()
	const { t } = useTranslation('agents')
	return (
		<ViewerTooltip>
			<button
				type="button"
				className="text-xs text-muted-foreground hover:text-foreground transition-colors shrink-0 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed min-h-[44px] inline-flex items-center"
				disabled={createSession.isPending || !canWrite}
				onClick={() => {
					trackEvent('session_restart_clicked', {
						source: 'session-detail-panel',
						session_id: session.id,
						actor_id: session.actorId,
						prior_status: session.status,
					})
					createSession.mutate(
						{
							actor_id: session.actorId,
							action_prompt: session.actionPrompt,
						},
						{ onError: (err) => toastSessionCreateError(err, navigate, workspaceId) },
					)
				}}
			>
				{createSession.isPending ? t('sessionDetail.restarting') : t('sessionDetail.restart')}
			</button>
		</ViewerTooltip>
	)
}

export function SessionDetailPanel({
	session,
	workspaceId,
	open,
	onOpenChange,
}: SessionDetailPanelProps) {
	const { t } = useTranslation('agents')
	const isLive =
		session?.status === 'running' ||
		session?.status === 'starting' ||
		session?.status === 'snapshotting'
	const { data: logs, isLoading: logsLoading } = useSessionLogs(
		session?.id ?? null,
		workspaceId,
		open,
		{ live: open && isLive },
	)
	const {
		producedObjects,
		producedFiles,
		isLoading: objectsLoading,
	} = useSessionAffectedObjects(
		session?.startedAt ?? null,
		session?.completedAt ?? null,
		workspaceId,
		open && !!session,
	)
	const [logView, setLogView] = useState<LogView>('transcript')

	const duration = session ? formatDurationBetween(session.startedAt, session.completedAt) : null
	const result = session?.result as Record<string, unknown> | null
	const errorMessage = typeof result?.error === 'string' ? result.error : undefined
	const rawExitCode = result?.exit_code
	const exitCode: number | null | undefined =
		typeof rawExitCode === 'number' || rawExitCode === null ? rawExitCode : undefined
	const failureReason = parseFailureReason(result)

	const lastResult = useMemo(() => getSessionResultDisplay(logs ?? []), [logs])
	const idleAwaitingInput = useMemo(() => isSessionIdleAwaitingInput(logs ?? []), [logs])
	const displayStatus =
		session?.status === 'running' && idleAwaitingInput ? 'idle' : (session?.status ?? '')

	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent side="right" className="sm:max-w-xl w-full overflow-y-auto">
				{session && (
					<>
						<SheetHeader className="pr-6">
							<SheetTitle className="text-base font-semibold" asChild>
								<div>
									<ExpandableTitle text={session.actionPrompt || t('sessionThread.untitled')} />
								</div>
							</SheetTitle>
							<SheetDescription className="sr-only">
								{t('sessionDetail.description')}
							</SheetDescription>
						</SheetHeader>

						{/* Metadata */}
						<div className="mt-4 space-y-3">
							<div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-sm">
								<SessionStatusBadge status={displayStatus} />
								{RESTARTABLE_STATUSES.has(session.status) && (
									<RestartSessionButton session={session} workspaceId={workspaceId} />
								)}
								{duration && (
									<span className="text-muted-foreground flex items-center gap-1">
										<Clock size={13} />
										{duration}
									</span>
								)}
								{session.startedAt && (
									<RelativeTime
										date={session.startedAt}
										className="text-muted-foreground text-sm"
									/>
								)}
							</div>

							{/* Error / non-zero exit code */}
							{failureReason ? (
								<FailureCard failureReason={failureReason} workspaceId={workspaceId} />
							) : (
								(errorMessage || (exitCode !== undefined && exitCode !== 0)) && (
									<div className="rounded-md bg-error/10 border border-error/20 px-3 py-2">
										<p className="text-sm text-error font-medium">
											{errorMessage ??
												(exitCode !== null
													? t('sessionDetail.exitedWithCode', { code: exitCode })
													: t('sessionDetail.processKilled'))}
										</p>
									</div>
								)
							)}
						</div>

						{/* Result — agent's last output */}
						{lastResult && (
							<div className="mt-6">
								<h4 className="text-xs font-medium uppercase tracking-wider text-muted-foreground mb-2">
									{t('sessionDetail.result')}
								</h4>
								<div
									className={cn(
										'rounded-md border p-3',
										lastResult.isError
											? 'border-error/20 bg-error/5'
											: 'border-border bg-secondary/30',
									)}
								>
									<AgentOutput content={lastResult.text} size="sm" />
								</div>
							</div>
						)}

						{/* Produced — S2 rename (bet 34706e2f, task 5). Objects first,
						    Files sub-group second; the Files heading is hidden
						    entirely when its count is 0 so the panel never carries a
						    dangling "Files · 0" line. */}
						<div className="mt-6">
							<h4 className="text-xs font-medium uppercase tracking-wider text-muted-foreground flex items-center gap-1.5 mb-2">
								<FileText size={13} />
								{t('sessionDetail.produced')}
								{producedObjects.length + producedFiles.length > 0 && (
									<span className="opacity-60">
										({producedObjects.length + producedFiles.length})
									</span>
								)}
							</h4>
							{objectsLoading ? (
								<div className="flex items-center justify-center py-4">
									<Spinner />
								</div>
							) : producedObjects.length === 0 && producedFiles.length === 0 ? (
								<p className="text-sm text-muted-foreground py-2 text-center">
									{t('sessionDetail.nothingProduced')}
								</p>
							) : (
								<div className="flex flex-col gap-3">
									{producedObjects.length > 0 ? (
										<section
											aria-label={t('sessionDetail.itemsCount', { total: producedObjects.length })}
										>
											<h5 className="mb-1.5 text-[10.5px] font-mono uppercase tracking-[0.09em] text-muted-foreground">
												{t('sessionDetail.itemsCount', { total: producedObjects.length })}
											</h5>
											<div className="space-y-1">
												{producedObjects.map((obj) => (
													<ObjectReference
														key={obj.entityId}
														objectId={obj.entityId}
														workspaceId={workspaceId}
														variant="block"
													/>
												))}
											</div>
										</section>
									) : null}
									{producedFiles.length > 0 ? (
										<section
											aria-label={t('sessionDetail.filesCount', { total: producedFiles.length })}
										>
											<h5 className="mb-1.5 text-[10.5px] font-mono uppercase tracking-[0.09em] text-muted-foreground">
												{t('sessionDetail.filesCount', { total: producedFiles.length })}
											</h5>
											<ul className="flex flex-col gap-1">
												{producedFiles.map((file) => (
													<li key={file.fileId}>
														<Link
															to="/$workspaceId/files/$fileId"
															params={{ workspaceId, fileId: file.fileId }}
															className="flex items-center gap-2.5 rounded-md border border-border bg-surface-sunken px-2.5 py-2 text-[13px] transition-colors hover:border-[color:var(--border-hover)] hover:bg-background hover:shadow-xs"
														>
															<TypeBadge type="file" variant="tile" size="sm" />
															<span className="flex min-w-0 flex-1 flex-col">
																<span className="truncate font-medium text-foreground">
																	{file.name ?? t('sessionDetail.untitledFile')}
																</span>
																<span className="truncate text-[10.5px] font-mono text-muted-foreground">
																	{[
																		file.mimeType,
																		file.sizeBytes != null ? formatSize(file.sizeBytes) : null,
																	]
																		.filter(Boolean)
																		.join(' · ')}
																</span>
															</span>
														</Link>
													</li>
												))}
											</ul>
										</section>
									) : null}
								</div>
							)}
						</div>

						{/* Logs */}
						<div className="mt-6">
							<div className="flex items-center justify-between mb-2">
								<h4 className="text-xs font-medium uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
									<Terminal size={13} />
									{t('sessionDetail.logs')}
								</h4>
								<div className="flex items-center gap-1">
									{(['transcript', 'raw'] as const).map((view) => (
										<button
											key={view}
											type="button"
											className={cn(
												'text-[11px] px-1.5 py-0.5 rounded transition-colors cursor-pointer capitalize',
												logView === view
													? 'bg-accent text-accent-foreground'
													: 'text-muted-foreground hover:text-foreground',
											)}
											onClick={() => setLogView(view)}
										>
											{t(`sessionDetail.view.${view}`)}
										</button>
									))}
								</div>
							</div>

							{logsLoading ? (
								<div className="flex items-center justify-center py-8">
									<Spinner />
								</div>
							) : logView === 'transcript' ? (
								<SessionLogTranscript logs={logs ?? []} />
							) : (
								<RawLogsView logs={logs ?? []} />
							)}
						</div>

						{/* Session ID */}
						<div className="mt-6 pt-4 border-t border-border">
							<p className="text-[11px] text-muted-foreground font-mono break-all">
								{t('sessionDetail.sessionId', { id: session.id })}
							</p>
						</div>
					</>
				)}
			</SheetContent>
		</Sheet>
	)
}
