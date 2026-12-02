import { AgentsIndexView } from '@/components/agents/agents-index-view'
import { PageHeader } from '@/components/layout/page-header'
import { CreatePicker, isCreateShortcut } from '@/components/shared/create-picker'
import { EmptyState } from '@/components/shared/empty-state'
import { ListSkeleton } from '@/components/shared/loading-skeleton'
import { QueryStateError } from '@/components/shared/query-state'
import { RouteError } from '@/components/shared/route-error'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Button } from '@/components/ui/button'
import { useActors } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import {
	useActiveWorkspaceSessions,
	useWorkspaceSessionStats,
	useWorkspaceSessions,
} from '@/hooks/use-sessions'
import { getActiveAgentSessions, isRunning } from '@/lib/agent-status'
import { trackAgentsRosterRendered } from '@/lib/analytics'
import { useWorkspace } from '@/lib/workspace-context'
import { createFileRoute } from '@tanstack/react-router'
import { Users } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'

export const Route = createFileRoute('/_authed/$workspaceId/agents/')({
	component: AgentsRoute,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

function AgentsRoute() {
	useDocumentTitle('Agents')
	const { workspaceId } = useWorkspace()
	const {
		data: actors,
		isLoading,
		isError: actorsFailed,
		error: actorsError,
		refetch: refetchActors,
	} = useActors(workspaceId)
	// Live status comes from the 100-newest list the sidebar uses (one request,
	// coalesced refetches). Counts and cost come from one grouped server query, so
	// neither grows with the size of the session history.
	const { data: sessions, isLoading: recentLoading } = useWorkspaceSessions(workspaceId)
	const { data: stats } = useWorkspaceSessionStats(workspaceId)
	// The one read of agent-status-live. On: the roster paints from the agents alone and takes
	// who is working from one small request for the active sessions. Off: it waits for the list.
	const statusLive = useFeatureFlag('agent-status-live')
	const active = useActiveWorkspaceSessions(workspaceId, statusLive)
	const statusPending = statusLive && active.isPending
	const [createPickerOpen, setCreatePickerOpen] = useState(false)
	const canWrite = useCanWrite()
	const [query, setQuery] = useState('')

	useEffect(() => {
		function onKeydown(event: KeyboardEvent) {
			if (!isCreateShortcut(event)) return
			event.preventDefault()
			setCreatePickerOpen(true)
		}
		window.addEventListener('keydown', onKeydown)
		return () => window.removeEventListener('keydown', onKeydown)
	}, [])

	const agents = useMemo(() => (actors ?? []).filter((a) => a.type === 'agent'), [actors])

	// Once per visit: the roster is on screen and every status is settled.
	const enteredAt = useRef(performance.now())
	const rosterReported = useRef(false)
	const statusSettled = statusLive ? !active.isPending : !recentLoading
	useEffect(() => {
		if (rosterReported.current || isLoading || !actors || !statusSettled) return
		rosterReported.current = true
		const agentIds = new Set(agents.map((a) => a.id))
		const workingIds = active.data
			? new Set(active.data.filter((s) => isRunning(s.status)).map((s) => s.actorId))
			: new Set(getActiveAgentSessions(sessions ?? []).map((s) => s.actorId))
		trackAgentsRosterRendered({
			duration_ms: Math.round(performance.now() - enteredAt.current),
			workspace_id: workspaceId,
			agent_count: agents.length,
			active_count: [...workingIds].filter((id) => agentIds.has(id)).length,
			agent_status_live: statusLive,
		})
	}, [isLoading, actors, statusSettled, agents, active.data, sessions, workspaceId, statusLive])

	if (isLoading || (!statusLive && recentLoading)) {
		return (
			<div>
				<PageHeader title="Agents" />
				<ListSkeleton />
				<CreatePicker
					open={createPickerOpen}
					onOpenChange={setCreatePickerOpen}
					defaultType="agent"
				/>
			</div>
		)
	}

	// A failed fetch must not fall through to "Nobody on this team yet".
	if (actorsFailed && !actors) {
		return (
			<div>
				<PageHeader title="Agents" />
				<QueryStateError
					title="Couldn't load agents"
					error={actorsError}
					onRetry={() => refetchActors()}
				/>
			</div>
		)
	}

	return (
		<div>
			{/* The list owns its header (search + Display need its state); the empty
			    state publishes the bare title. */}
			{agents.length === 0 && <PageHeader title="Agents" />}
			{agents.length === 0 ? (
				<EmptyState
					emphasis="page"
					icon={<Users size={28} aria-hidden />}
					title="Nobody on this team yet."
					description="Agents own one outcome each and run on their own. Add the first one to get started."
					action={
						<ViewerTooltip>
							<Button disabled={!canWrite} onClick={() => setCreatePickerOpen(true)}>
								Create an agent
							</Button>
						</ViewerTooltip>
					}
				/>
			) : (
				<AgentsIndexView
					workspaceId={workspaceId}
					agents={agents}
					sessions={sessions ?? []}
					stats={stats}
					activeSessions={statusLive ? active.data : undefined}
					statusPending={statusPending}
					query={query}
					onQueryChange={setQuery}
				/>
			)}
			<CreatePicker
				open={createPickerOpen}
				onOpenChange={setCreatePickerOpen}
				defaultType="agent"
			/>
		</div>
	)
}
