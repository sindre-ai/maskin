import { AgentAccessSection } from '@/components/agents/agent-access-section'
import { AgentCallButton } from '@/components/agents/agent-call-button'
import { AgentComposer } from '@/components/agents/agent-composer'
import { AgentComputerSection } from '@/components/agents/agent-computer-section'
import { AgentDetailHeader, AgentWorksIn } from '@/components/agents/agent-detail-header'
import { AgentDrivingSection } from '@/components/agents/agent-driving-section'
import { AgentExtensionsSection } from '@/components/agents/agent-extensions-section'
import { AgentFailedBanner, AgentWorkingNowCard } from '@/components/agents/agent-focus-card'
import { AgentInstructionsSection } from '@/components/agents/agent-instructions-section'
import { AgentOverview } from '@/components/agents/agent-overview'
import { getPortraitStatus } from '@/components/agents/agent-portrait-card'
import { AgentRunPauseButton } from '@/components/agents/agent-run-pause-button'
import { AgentSectionHeading } from '@/components/agents/agent-section-heading'
import { AgentSessionsSection } from '@/components/agents/agent-sessions-section'
import { AgentSetupLine, type SetupSection } from '@/components/agents/agent-setup-line'
import { AgentSkillsSection } from '@/components/agents/agent-skills-section'
import { AgentTriggersSection } from '@/components/agents/agent-triggers-section'
import { AgentUsageBlock } from '@/components/agents/agent-usage-block'
import { PageHeader } from '@/components/layout/page-header'
import { EditorBanner } from '@/components/shared/editor-banner'
import { FLOATING_CONTROLS } from '@/components/shared/floating-footer'
import { PendingChangeCard } from '@/components/shared/pending-change-card'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useAgentPause, useAgentRun, useDeleteActor } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import { useObjectFacets } from '@/hooks/use-objects'
import { useActiveWorkspaceSessions, useActorSessions } from '@/hooks/use-sessions'
import { useTriggerSummaries } from '@/hooks/use-triggers'
import { type AgentTab, DEFAULT_AGENT_TAB, deriveAgentFocus } from '@/lib/agent-detail'
import { deriveAgentStatus, groupSessionsByAgent, isActive } from '@/lib/agent-status'
import { type ActorResponse, ApiError } from '@/lib/api'
import { cn } from '@/lib/cn'
import { errorSentence } from '@/lib/error-sentence'
import { backgroundTitle, buildBackgroundThreads } from '@/lib/session-thread'
import { useWorkspace } from '@/lib/workspace-context'
import { usesItemDriverTarget } from '@maskin/shared'
import { useNavigate } from '@tanstack/react-router'
import { ChevronLeft, ChevronRight, MoreHorizontal, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'

const TAB_TRIGGER_CLASS =
	'rounded-none border-b-2 border-transparent px-0 pt-2.5 pb-[11px] text-[15px] font-semibold leading-snug text-muted-foreground data-[state=active]:border-foreground data-[state=active]:bg-transparent data-[state=active]:font-bold data-[state=active]:text-foreground data-[state=active]:shadow-none'

export function AgentDetailView({
	agent,
	tab: controlledTab,
	onTabChange,
	simplified = false,
}: {
	agent: ActorResponse
	/** The open tab, when the route owns it (the `tab` search param). Without it the view keeps its own. */
	tab?: AgentTab
	onTabChange?: (tab: AgentTab) => void
	/**
	 * The simpler page (flag simpler-agent-page, read once by the route): opens on Overview, Setup,
	 * Triggers, Items and Computer are tabs, the muted setup line sits under the name, and Disable and
	 * Delete sit in a menu. Off draws the page as it was.
	 */
	simplified?: boolean
}) {
	const { workspaceId } = useWorkspace()
	const { data: sessions } = useActorSessions(agent.id, workspaceId)
	// The pill, the Now block and the queue read the small active-sessions request, so they do not
	// wait on the history list. The Agents list makes the same request.
	const { data: activeSessions } = useActiveWorkspaceSessions(workspaceId, simplified)
	const { data: triggers } = useTriggerSummaries(workspaceId)
	const { data: drivenFacets } = useObjectFacets(workspaceId, { driver: agent.id })
	const run = useAgentRun(workspaceId)
	const pause = useAgentPause(workspaceId)
	const deleteActor = useDeleteActor(workspaceId)
	const canWrite = useCanWrite()
	const navigate = useNavigate()
	const [confirmDelete, setConfirmDelete] = useState(false)
	const [ownTab, setOwnTab] = useState<AgentTab>(DEFAULT_AGENT_TAB)
	// A route that owns the tab (it passes onTabChange) has no ?tab= on the default Setup tab, so an
	// absent value means Setup, never a stale local tab left over from the previous agent.
	const tab = controlledTab ?? (onTabChange ? DEFAULT_AGENT_TAB : ownTab)
	// The run open in the side panel. The banner and the Working-now card open runs too, so
	// the page owns it and hands it to whichever sessions list is on screen.
	const [openSessionId, setOpenSessionId] = useState<string | null>(null)

	const changeTab = useCallback(
		(next: AgentTab) => {
			setOwnTab(next)
			onTabChange?.(next)
		},
		[onTabChange],
	)

	const sessionList = sessions ?? []
	const sessionsByAgent = useMemo(() => groupSessionsByAgent(sessionList), [sessionList])
	const sessionsForStatus = useMemo(() => {
		if (!simplified || !activeSessions) return sessionsByAgent
		// Live state is the active request's; the history only adds a failed latest run.
		const mine = activeSessions
			.filter((s) => s.actorId === agent.id)
			.map((s) => ({ actorId: s.actorId, status: s.status, createdAt: null as string | null }))
		const finished = sessionList.filter((s) => !isActive(s.status))
		return groupSessionsByAgent([...mine, ...finished])
	}, [simplified, activeSessions, sessionsByAgent, sessionList, agent.id])
	const portrait = getPortraitStatus(agent, deriveAgentStatus(agent.id, sessionsForStatus))
	const isDisabled = portrait === 'paused'
	const focus = useMemo(() => deriveAgentFocus(sessionList), [sessionList])
	const triggerCount = useMemo(
		() =>
			(triggers ?? []).filter(
				(t) => t.targetActorId === agent.id && !usesItemDriverTarget(t.config),
			).length,
		[triggers, agent.id],
	)
	const triggerNames = useMemo(
		() => new Map((triggers ?? []).map((t) => [t.id, t.name])),
		[triggers],
	)

	// A run is opened through its thread (a follow-up carries on in the run it continues).
	// The panel lives in the sessions list, which only the Sessions tab has, so opening a run
	// from the banner brings the person to Sessions first.
	const openRun = useCallback(
		(sessionId: string) => {
			const thread = buildBackgroundThreads(sessionList, agent.name).find((t) =>
				t.sessionIds.includes(sessionId),
			)
			if (!thread) return
			// The simpler page's Recent list is on Overview, where the run opens in place.
			if (!simplified && tab !== 'sessions') changeTab('sessions')
			setOpenSessionId(thread.id)
		},
		[sessionList, agent.name, tab, changeTab, simplified],
	)

	// The setup line opens Setup at one section: scroll there and put focus on its heading.
	const [pendingSection, setPendingSection] = useState<SetupSection | null>(null)
	const openSetupSection = useCallback(
		(section: SetupSection) => {
			setPendingSection(section)
			changeTab('setup')
		},
		[changeTab],
	)
	useEffect(() => {
		if (!pendingSection || tab !== 'setup') return
		const target = document.getElementById(`setup-${pendingSection}`)
		target?.scrollIntoView({ block: 'start' })
		target?.querySelector<HTMLElement>('h2')?.focus()
		setPendingSection(null)
	}, [pendingSection, tab])

	const handleDelete = useCallback(() => {
		// The delete runs on in the background (toast in useDeleteActor), so leave now.
		setConfirmDelete(false)
		deleteActor.mutate({ id: agent.id, name: agent.name })
		navigate({ to: '/$workspaceId/agents', params: { workspaceId } })
	}, [agent.id, agent.name, deleteActor, navigate, workspaceId])

	// Message hands the person to the agent's chat and its own composer.
	const message = useCallback(
		() =>
			navigate({
				to: '/$workspaceId/chats/new',
				params: { workspaceId },
				search: { agentId: agent.id, agentName: agent.name },
			}),
		[navigate, workspaceId, agent.id, agent.name],
	)

	// The bar's agent-level control is the enable/disable switch, bordered and amber in both
	// states. `POST /actors/:id/pause` sets agentState `paused` and stops its live sessions,
	// `POST /actors/:id/run` sets it back to `running` and resumes.
	const runPause = (
		<AgentRunPauseButton
			isActive={!isDisabled}
			onRun={() =>
				run.mutate(
					{ id: agent.id },
					{ onError: (err) => toast.error(errorSentence(err, `Couldn't enable ${agent.name}`)) },
				)
			}
			onPause={() =>
				pause.mutate(agent.id, {
					onError: (err) => toast.error(errorSentence(err, `Couldn't disable ${agent.name}`)),
				})
			}
			isRunPending={run.isPending}
			isPausePending={pause.isPending}
			runLabel="Enable agent"
			pauseLabel="Disable agent"
			tone="warning"
			density="nav"
		/>
	)

	// System agents cannot be removed — the backend enforces it on DELETE /api/actors/:id too.
	// The trash icon swaps in an inline "Delete this agent?" confirm rather than a dialog.
	const actions = (
		<div className="flex items-center gap-2">
			<ViewerTooltip>
				<Button
					size="sm"
					className="h-8 rounded-full px-4 text-[13px] font-semibold"
					disabled={!canWrite}
					onClick={message}
				>
					Message
				</Button>
			</ViewerTooltip>
			<AgentCallButton agent={agent} variant="thread" />
			{!simplified && runPause}
			{simplified && (
				<AgentMoreMenu
					isDisabled={isDisabled}
					canDelete={!agent.isSystem}
					canWrite={canWrite}
					onToggle={() =>
						isDisabled
							? run.mutate(
									{ id: agent.id },
									{
										onError: (err) =>
											toast.error(errorSentence(err, `Couldn't enable ${agent.name}`)),
									},
								)
							: pause.mutate(agent.id, {
									onError: (err) =>
										toast.error(
											err instanceof ApiError ? err.message : `Couldn't disable ${agent.name}`,
										),
								})
					}
					onDelete={() => setConfirmDelete(true)}
				/>
			)}
			{!agent.isSystem &&
				(confirmDelete ? (
					<div className="flex items-center gap-2">
						<span className="text-xs text-error">Delete this agent?</span>
						<Button
							variant="destructive"
							size="sm"
							onClick={handleDelete}
							disabled={deleteActor.isPending}
						>
							{deleteActor.isPending ? 'Deleting...' : 'Confirm'}
						</Button>
						<Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>
							Cancel
						</Button>
					</div>
				) : simplified ? null : (
					<ViewerTooltip>
						<Button
							variant="ghost"
							size="icon"
							className="h-7 w-7 text-muted-foreground hover:text-error"
							disabled={!canWrite}
							onClick={() => setConfirmDelete(true)}
							aria-label="Delete agent"
						>
							<Trash2 size={15} />
						</Button>
					</ViewerTooltip>
				))}
		</div>
	)

	const liveSession = focus?.kind === 'working' ? focus.session : null
	const liveTitle = liveSession
		? backgroundTitle(
				liveSession.triggerId ? triggerNames.get(liveSession.triggerId) : undefined,
				liveSession.actionPrompt,
			)
		: ''

	return (
		<>
			{/* `Agents › {name}` in the compact detail bar, with Message, Live and the
			    enable/disable switch at the right. */}
			<PageHeader
				crumb={{
					parentLabel: 'Agents',
					parentTo: '/$workspaceId/agents',
					parentParams: { workspaceId },
					label: agent.name,
				}}
				actions={actions}
			/>
			{/* w-full: a flex item otherwise shrink-wraps to its widest no-wrap text (an agent's
			    description) and overflows a phone screen. Left-aligned, as in v3. */}
			<div className="flex w-full max-w-280 flex-col gap-6">
				{/* Below 640px the simpler page's other tabs open as their own screens: the identity
				    block gives way to a back row. */}
				{simplified && tab !== 'overview' && (
					<button
						type="button"
						onClick={() => changeTab('overview')}
						className="-mb-2 flex items-center gap-1 self-start rounded-md px-1 py-2 text-[15px] font-semibold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:hidden"
					>
						<ChevronLeft size={18} aria-hidden />
						{agent.name}
					</button>
				)}
				{/* The lock card sits outside the block that hides on a phone, so it shows above the
				    content on every tab. */}
				<PendingChangeCard kind="agent" id={agent.id} locked={agent.edit_locked === true} />
				<div
					className={cn(
						'flex flex-col gap-6',
						simplified && tab !== 'overview' && 'hidden sm:flex',
					)}
				>
					<AgentDetailHeader
						agent={agent}
						portrait={portrait}
						setupLine={
							simplified ? <AgentSetupLine agent={agent} onOpen={openSetupSection} /> : undefined
						}
					/>
					{isDisabled ? (
						<EditorBanner tone="info">
							Disabled. Running sessions were held where they stopped. Enable the agent to continue.
						</EditorBanner>
					) : !simplified && focus?.kind === 'working' && liveSession ? (
						<AgentWorkingNowCard
							session={liveSession}
							title={liveTitle}
							onWatch={() => openRun(liveSession.id)}
							onMessage={message}
						/>
					) : focus?.kind === 'failed' ? (
						<AgentFailedBanner
							agent={agent}
							session={focus.session}
							onSeeLog={() => openRun(focus.session.id)}
						/>
					) : null}
				</div>

				<Tabs value={tab} onValueChange={(v) => changeTab(v as AgentTab)}>
					<TabsList
						variant="default"
						aria-label="Agent sections"
						className={cn(
							'h-auto w-full justify-start gap-6 overflow-x-auto rounded-none border-b border-border bg-transparent p-0',
							simplified && 'hidden sm:flex',
						)}
					>
						{simplified && (
							<TabsTrigger value="overview" className={TAB_TRIGGER_CLASS}>
								Overview
							</TabsTrigger>
						)}
						<TabsTrigger value="setup" className={TAB_TRIGGER_CLASS}>
							Setup
						</TabsTrigger>
						<TabsTrigger value="triggers" className={TAB_TRIGGER_CLASS}>
							Triggers
							{!simplified && <TabCount count={triggerCount} />}
						</TabsTrigger>
						<TabsTrigger value="items" className={TAB_TRIGGER_CLASS}>
							Items
							{!simplified && <TabCount count={drivenFacets?.total ?? 0} />}
						</TabsTrigger>
						{!simplified && (
							<TabsTrigger value="sessions" className={TAB_TRIGGER_CLASS}>
								Sessions
								<TabCount count={sessionList.length} />
							</TabsTrigger>
						)}
						<TabsTrigger value="computer" className={TAB_TRIGGER_CLASS}>
							Computer
						</TabsTrigger>
					</TabsList>

					{simplified && (
						<TabsContent value="overview" className="mt-5">
							<AgentOverview
								agent={agent}
								openId={openSessionId}
								onOpenIdChange={setOpenSessionId}
								onOpenRun={openRun}
								sectionsList={<AgentSectionsList onOpen={changeTab} />}
							/>
						</TabsContent>
					)}
					<TabsContent value="setup" className="mt-4 flex flex-col gap-6">
						<div id="setup-prompt">
							<AgentInstructionsSection
								agent={agent}
								title={simplified ? 'System prompt' : 'Instructions'}
							/>
						</div>
						{simplified && <AgentWorksIn agent={agent} />}
						<AgentExtensionsSection agent={agent} />
						<div id="setup-skills">
							<AgentSkillsSection agent={agent} />
						</div>
						<div id="setup-tools">
							<AgentAccessSection agent={agent} />
						</div>
						{/* "Reset to defaults" (v3) waits for backend support. The model is read only here. */}
						{simplified && <AgentModelRow provider={agent.llm_provider} />}
						{simplified && <AgentUsageBlock agent={agent} workspaceId={workspaceId} />}
						{!agent.isSystem && (
							<SetupDelete
								disabled={!canWrite}
								onDelete={handleDelete}
								pending={deleteActor.isPending}
							/>
						)}
					</TabsContent>
					<TabsContent value="triggers" className="mt-5">
						<AgentTriggersSection agent={agent} />
					</TabsContent>
					<TabsContent value="items" className="mt-5">
						<AgentDrivingSection agent={agent} />
					</TabsContent>
					{!simplified && (
						<TabsContent value="sessions" className="mt-5 flex flex-col gap-6">
							<AgentSessionsSection
								agent={agent}
								openId={openSessionId}
								onOpenIdChange={setOpenSessionId}
							/>
							<AgentUsageBlock agent={agent} workspaceId={workspaceId} />
							{/* Pinned to the bottom of the view with no background: the sessions scroll up behind it. */}
							<div className={`pointer-events-none sticky bottom-0 z-10 pt-4 ${FLOATING_CONTROLS}`}>
								<AgentComposer agent={agent} />
							</div>
						</TabsContent>
					)}
					<TabsContent value="computer" className="mt-5">
						<AgentComputerSection agent={agent} />
					</TabsContent>
				</Tabs>
			</div>
		</>
	)
}

/** The ··· menu of the simpler page: the rare actions that used to sit in the bar. */
function AgentMoreMenu({
	isDisabled,
	canDelete,
	canWrite,
	onToggle,
	onDelete,
}: {
	isDisabled: boolean
	canDelete: boolean
	canWrite: boolean
	onToggle: () => void
	onDelete: () => void
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button variant="ghost" size="icon" className="h-8 w-8" aria-label="More actions">
					<MoreHorizontal size={16} aria-hidden />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuItem disabled={!canWrite} onSelect={onToggle}>
					{isDisabled ? 'Enable agent' : 'Disable agent'}
				</DropdownMenuItem>
				{canDelete && (
					<DropdownMenuItem disabled={!canWrite} className="text-error" onSelect={onDelete}>
						Delete agent
					</DropdownMenuItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

const SECTION_ROWS: Array<{ tab: AgentTab; label: string }> = [
	{ tab: 'overview', label: 'Overview' },
	{ tab: 'setup', label: 'Setup' },
	{ tab: 'triggers', label: 'Triggers' },
	{ tab: 'items', label: 'Items' },
	{ tab: 'computer', label: 'Computer' },
]

/** Below 640px: the tabs as one row each, drawn after the first Recent rows. Overview is the current page. */
function AgentSectionsList({ onOpen }: { onOpen: (tab: AgentTab) => void }) {
	return (
		<nav aria-label="Agent sections" className="flex flex-col border-y border-border">
			{SECTION_ROWS.map((row) => {
				const current = row.tab === 'overview'
				return (
					<button
						key={row.tab}
						type="button"
						aria-current={current ? 'page' : undefined}
						onClick={() => onOpen(row.tab)}
						className={cn(
							'flex min-h-11 items-center justify-between px-1 text-left text-[15px] transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
							current ? 'bg-muted/40 font-bold text-foreground' : 'font-semibold text-foreground',
						)}
					>
						{row.label}
						{!current && <ChevronRight size={16} aria-hidden className="text-muted-foreground" />}
					</button>
				)
			})}
		</nav>
	)
}

/** The model, read only: web has no picker yet. */
function AgentModelRow({ provider }: { provider: string | null }) {
	return (
		<section aria-labelledby="agent-model-heading" className="flex flex-col gap-2.5">
			<AgentSectionHeading id="agent-model-heading" title="Model" quiet />
			<p className="border-t border-border px-1 pt-3 text-[15px] text-foreground">
				{provider?.trim() || 'Workspace default'}
			</p>
		</section>
	)
}

/** The Setup tab's danger row: its own inline confirm, apart from the bar's trash icon. */
function SetupDelete({
	disabled,
	pending,
	onDelete,
}: {
	disabled: boolean
	pending: boolean
	onDelete: () => void
}) {
	const [confirming, setConfirming] = useState(false)
	return (
		<section className="flex items-center justify-between gap-3 border-t border-border pt-4">
			<p className="text-[15px] text-muted-foreground">
				{confirming ? 'Remove it for good?' : 'Removes the agent and its setup.'}
			</p>
			{confirming ? (
				<div className="flex items-center gap-2">
					<Button variant="destructive" size="sm" onClick={onDelete} disabled={pending}>
						{pending ? 'Removing...' : 'Remove'}
					</Button>
					<Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>
						Keep
					</Button>
				</div>
			) : (
				<ViewerTooltip>
					<Button
						variant="outline"
						size="sm"
						className="text-error"
						disabled={disabled}
						onClick={() => setConfirming(true)}
					>
						Delete this agent
					</Button>
				</ViewerTooltip>
			)}
		</section>
	)
}

function TabCount({ count }: { count: number }) {
	if (count <= 0) return null
	return <span className="ml-1.5 text-[15px] font-medium text-muted-foreground">{count}</span>
}
