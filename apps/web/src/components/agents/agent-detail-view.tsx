import { AgentAccessSection } from '@/components/agents/agent-access-section'
import { AgentCallButton } from '@/components/agents/agent-call-button'
import { AgentComputerSection } from '@/components/agents/agent-computer-section'
import { AgentDetailHeader, AgentWorksIn } from '@/components/agents/agent-detail-header'
import { AgentDrivingSection } from '@/components/agents/agent-driving-section'
import { AgentExtensionsSection } from '@/components/agents/agent-extensions-section'
import { AgentFailedBanner } from '@/components/agents/agent-focus-card'
import { AgentInstructionsSection } from '@/components/agents/agent-instructions-section'
import { AgentOverview } from '@/components/agents/agent-overview'
import { getPortraitStatus } from '@/components/agents/agent-portrait-card'
import { AgentSectionHeading } from '@/components/agents/agent-section-heading'
import { AgentSetupLine, type SetupSection } from '@/components/agents/agent-setup-line'
import { AgentSkillsSection } from '@/components/agents/agent-skills-section'
import { AgentTriggersSection } from '@/components/agents/agent-triggers-section'
import { AgentUsageBlock } from '@/components/agents/agent-usage-block'
import { PageHeader } from '@/components/layout/page-header'
import { EditorBanner } from '@/components/shared/editor-banner'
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
import { useActiveWorkspaceSessions, useActorSessions } from '@/hooks/use-sessions'
import { type AgentTab, DEFAULT_AGENT_TAB, deriveAgentFocus } from '@/lib/agent-detail'
import { deriveAgentStatus, groupSessionsByAgent, isActive } from '@/lib/agent-status'
import { type ActorResponse, ApiError } from '@/lib/api'
import { cn } from '@/lib/cn'
import { errorSentence } from '@/lib/error-sentence'
import { buildBackgroundThreads } from '@/lib/session-thread'
import { useWorkspace } from '@/lib/workspace-context'
import { useNavigate } from '@tanstack/react-router'
import { ChevronLeft, ChevronRight, MoreHorizontal } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

const TAB_TRIGGER_CLASS =
	'rounded-none border-b-2 border-transparent px-0 pt-2.5 pb-[11px] text-[15px] font-semibold leading-snug text-muted-foreground data-[state=active]:border-foreground data-[state=active]:bg-transparent data-[state=active]:font-bold data-[state=active]:text-foreground data-[state=active]:shadow-none'

export function AgentDetailView({
	agent,
	tab: controlledTab,
	onTabChange,
}: {
	agent: ActorResponse
	/** The open tab, when the route owns it (the `tab` search param). Without it the view keeps its own. */
	tab?: AgentTab
	onTabChange?: (tab: AgentTab) => void
}) {
	const { t } = useTranslation('agents')
	const { workspaceId } = useWorkspace()
	const { data: sessions } = useActorSessions(agent.id, workspaceId)
	// The pill, the Now block and the queue read the small active-sessions request, so they do not
	// wait on the history list. The Agents list makes the same request.
	const { data: activeSessions } = useActiveWorkspaceSessions(workspaceId)
	const run = useAgentRun(workspaceId)
	const pause = useAgentPause(workspaceId)
	const deleteActor = useDeleteActor(workspaceId)
	const canWrite = useCanWrite()
	const navigate = useNavigate()
	const [confirmDelete, setConfirmDelete] = useState(false)
	const [ownTab, setOwnTab] = useState<AgentTab>(DEFAULT_AGENT_TAB)
	// A route that owns the tab (it passes onTabChange) has no ?tab= on the default Overview tab, so
	// an absent value means Overview, never a stale local tab left over from the previous agent.
	const tab = controlledTab ?? (onTabChange ? DEFAULT_AGENT_TAB : ownTab)
	// The run open in the side panel. The failed banner opens runs too, so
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
		if (!activeSessions) return sessionsByAgent
		// Live state is the active request's; the history only adds a failed latest run.
		const mine = activeSessions
			.filter((s) => s.actorId === agent.id)
			.map((s) => ({ actorId: s.actorId, status: s.status, createdAt: null as string | null }))
		const finished = sessionList.filter((s) => !isActive(s.status))
		return groupSessionsByAgent([...mine, ...finished])
	}, [activeSessions, sessionsByAgent, sessionList, agent.id])
	const portrait = getPortraitStatus(agent, deriveAgentStatus(agent.id, sessionsForStatus))
	const isDisabled = portrait === 'paused'
	const focus = useMemo(() => deriveAgentFocus(sessionList), [sessionList])
	// A run is opened through its thread (a follow-up carries on in the run it continues).
	const openRun = useCallback(
		(sessionId: string) => {
			const thread = buildBackgroundThreads(sessionList, agent.name).find((thread) =>
				thread.sessionIds.includes(sessionId),
			)
			if (!thread) return
			setOpenSessionId(thread.id)
		},
		[sessionList, agent.name],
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

	// System agents cannot be removed — the backend enforces it on DELETE /api/actors/:id too.
	// Delete agent in the ··· menu opens an inline "Delete this agent?" confirm rather than a dialog.
	const actions = (
		<div className="flex items-center gap-2">
			<ViewerTooltip>
				<Button
					size="sm"
					className="h-8 rounded-full px-4 text-[13px] font-semibold"
					disabled={!canWrite}
					onClick={message}
				>
					{t('agentDetail.message')}
				</Button>
			</ViewerTooltip>
			<AgentCallButton agent={agent} variant="thread" />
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
										toast.error(
											errorSentence(err, t('agentDetail.enableFailed', { name: agent.name })),
										),
								},
							)
						: pause.mutate(agent.id, {
								onError: (err) =>
									toast.error(
										err instanceof ApiError
											? err.message
											: t('agentDetail.disableFailed', { name: agent.name }),
									),
							})
				}
				onDelete={() => setConfirmDelete(true)}
			/>
			{!agent.isSystem && confirmDelete && (
				<div className="flex items-center gap-2">
					<span className="text-xs text-error">{t('agentDetail.deleteConfirm')}</span>
					<Button
						variant="destructive"
						size="sm"
						onClick={handleDelete}
						disabled={deleteActor.isPending}
					>
						{deleteActor.isPending ? t('agentDetail.deleting') : t('shared:action.confirm')}
					</Button>
					<Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>
						{t('shared:action.cancel')}
					</Button>
				</div>
			)}
		</div>
	)

	return (
		<>
			{/* `Agents › {name}` in the compact detail bar, with Message, Live and the
			    enable/disable switch at the right. */}
			<PageHeader
				crumb={{
					parentLabel: t('agentList.title'),
					parentTo: '/$workspaceId/agents',
					parentParams: { workspaceId },
					label: agent.name,
				}}
				actions={actions}
			/>
			{/* w-full: a flex item otherwise shrink-wraps to its widest no-wrap text (an agent's
			    description) and overflows a phone screen. Left-aligned, as in v3. */}
			<div className="flex w-full max-w-280 flex-col gap-6">
				{/* Below 640px the other tabs open as their own screens: the identity
				    block gives way to a back row. */}
				{tab !== 'overview' && (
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
				<div className={cn('flex flex-col gap-6', tab !== 'overview' && 'hidden sm:flex')}>
					<AgentDetailHeader
						agent={agent}
						portrait={portrait}
						setupLine={<AgentSetupLine agent={agent} onOpen={openSetupSection} />}
					/>
					{isDisabled ? (
						<EditorBanner tone="info">{t('agentDetail.disabledBanner')}</EditorBanner>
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
						aria-label={t('agentDetail.sections')}
						className={cn(
							'h-auto w-full justify-start gap-6 overflow-x-auto rounded-none border-b border-border bg-transparent p-0',
							'hidden sm:flex',
						)}
					>
						<TabsTrigger value="overview" className={TAB_TRIGGER_CLASS}>
							{t('agentDetail.tabOverview')}
						</TabsTrigger>
						<TabsTrigger value="setup" className={TAB_TRIGGER_CLASS}>
							{t('agentDetail.tabSetup')}
						</TabsTrigger>
						<TabsTrigger value="triggers" className={TAB_TRIGGER_CLASS}>
							{t('agentDetail.tabTriggers')}
						</TabsTrigger>
						<TabsTrigger value="items" className={TAB_TRIGGER_CLASS}>
							{t('agentDetail.tabItems')}
						</TabsTrigger>
						<TabsTrigger value="computer" className={TAB_TRIGGER_CLASS}>
							{t('agentDetail.tabComputer')}
						</TabsTrigger>
					</TabsList>

					<TabsContent value="overview" className="mt-5">
						<AgentOverview
							agent={agent}
							openId={openSessionId}
							onOpenIdChange={setOpenSessionId}
							onOpenRun={openRun}
							sectionsList={<AgentSectionsList onOpen={changeTab} />}
						/>
					</TabsContent>
					<TabsContent value="setup" className="mt-4 flex flex-col gap-6">
						<div id="setup-prompt">
							<AgentInstructionsSection agent={agent} title={t('agentInstructions.systemPrompt')} />
						</div>
						<AgentWorksIn agent={agent} />
						<AgentExtensionsSection agent={agent} />
						<div id="setup-skills">
							<AgentSkillsSection agent={agent} />
						</div>
						<div id="setup-tools">
							<AgentAccessSection agent={agent} />
						</div>
						{/* "Reset to defaults" (v3) waits for backend support. The model is read only here. */}
						<AgentModelRow provider={agent.llm_provider} />
						<AgentUsageBlock agent={agent} workspaceId={workspaceId} />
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
					<TabsContent value="computer" className="mt-5">
						<AgentComputerSection agent={agent} />
					</TabsContent>
				</Tabs>
			</div>
		</>
	)
}

/** The ··· menu: the rare actions (Disable and Delete). */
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
	const { t } = useTranslation('agents')
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button
					variant="ghost"
					size="icon"
					className="h-8 w-8"
					aria-label={t('agentDetail.moreActions')}
				>
					<MoreHorizontal size={16} aria-hidden />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuItem disabled={!canWrite} onSelect={onToggle}>
					{isDisabled ? t('agentDetail.enableAgent') : t('agentDetail.disableAgent')}
				</DropdownMenuItem>
				{canDelete && (
					<DropdownMenuItem disabled={!canWrite} className="text-error" onSelect={onDelete}>
						{t('agentDetail.deleteAgent')}
					</DropdownMenuItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

const SECTION_ROWS: Array<{ tab: AgentTab; labelKey: string }> = [
	{ tab: 'overview', labelKey: 'agentDetail.tabOverview' },
	{ tab: 'setup', labelKey: 'agentDetail.tabSetup' },
	{ tab: 'triggers', labelKey: 'agentDetail.tabTriggers' },
	{ tab: 'items', labelKey: 'agentDetail.tabItems' },
	{ tab: 'computer', labelKey: 'agentDetail.tabComputer' },
]

/** Below 640px: the tabs as one row each, drawn after the first Recent rows. Overview is the current page. */
function AgentSectionsList({ onOpen }: { onOpen: (tab: AgentTab) => void }) {
	const { t } = useTranslation('agents')
	return (
		<nav aria-label={t('agentDetail.sections')} className="flex flex-col border-y border-border">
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
						{t(row.labelKey)}
						{!current && <ChevronRight size={16} aria-hidden className="text-muted-foreground" />}
					</button>
				)
			})}
		</nav>
	)
}

/** The model, read only: web has no picker yet. */
function AgentModelRow({ provider }: { provider: string | null }) {
	const { t } = useTranslation('agents')
	return (
		<section aria-labelledby="agent-model-heading" className="flex flex-col gap-2.5">
			<AgentSectionHeading id="agent-model-heading" title={t('agentForm.model')} quiet />
			<p className="border-t border-border px-1 pt-3 text-[15px] text-foreground">
				{provider?.trim() || t('agentDetail.workspaceDefault')}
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
	const { t } = useTranslation('agents')
	const [confirming, setConfirming] = useState(false)
	return (
		<section className="flex items-center justify-between gap-3 border-t border-border pt-4">
			<p className="text-[15px] text-muted-foreground">
				{confirming ? t('agentDetail.removeConfirm') : t('agentDetail.removeHint')}
			</p>
			{confirming ? (
				<div className="flex items-center gap-2">
					<Button variant="destructive" size="sm" onClick={onDelete} disabled={pending}>
						{pending ? t('agentDetail.removing') : t('agentDetail.remove')}
					</Button>
					<Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>
						{t('agentDetail.keep')}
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
						{t('agentDetail.deleteThisAgent')}
					</Button>
				</ViewerTooltip>
			)}
		</section>
	)
}
