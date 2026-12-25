import { useSidebar } from '@/components/ui/sidebar'
import { Skeleton } from '@/components/ui/skeleton'
import { useActiveAgents } from '@/hooks/use-active-agents'
import { trackNavItemClicked } from '@/lib/analytics'
import { cn } from '@/lib/cn'
import i18n from '@/lib/i18n'
import { Link } from '@tanstack/react-router'
import { ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'

// The headline is a state, not a tally — the tile already carries the number
// (mockup line 8795). Nothing running is our equivalent of the mockup's
// `sessionsPaused` branch: the row still reads, it just reads as quiet.
export function workingLabel(agentCount: number): string {
	return agentCount > 0
		? i18n.t('entry.activity.workingState', { ns: 'leftovers' })
		: i18n.t('entry.activity.idle', { ns: 'leftovers' })
}

export function sessionsLabel(count: number): string {
	if (count === 0) return i18n.t('entry.activity.nothingRunning', { ns: 'leftovers' })
	return i18n.t('entry.activity.sessions', { ns: 'leftovers', count })
}

/**
 * The sidebar's agents row — mockup lines 83–89 (rail: 127–130).
 *
 * A bordered count tile carrying a live dot, the working/idle state, and the
 * session total, with a chevron because the whole row navigates to Agents —
 * which is how the v2 shell reaches that page at all, since Agents is not a
 * sidebar nav entry. Collapsed, the tile survives on its own.
 */
export function SidebarActivity({ workspaceId }: { workspaceId: string }) {
	const { t } = useTranslation('leftovers')
	// The tile counts agents, the sub-line counts sessions — the mockup's
	// `railAgentsCount` / `liveTotal` split. `agents` is already one row per
	// distinct agent, so the session total has to come from the hook's own
	// count rather than this list's length.
	const {
		agents,
		activeSessionCount: sessionCount,
		isLoading,
		isError,
	} = useActiveAgents(workspaceId)
	const { setOpenMobile } = useSidebar()

	if (isError) return null
	if (isLoading) return <SidebarActivityLoading />

	const agentCount = agents.length
	const isWorking = agentCount > 0
	const summary = t('entry.activity.summary', {
		count: agentCount,
		sessions: sessionsLabel(sessionCount),
	})

	return (
		<>
			<Link
				to="/$workspaceId/agents"
				params={{ workspaceId }}
				title={summary}
				aria-label={
					isWorking
						? t('entry.activity.ariaWorking', { count: agentCount })
						: t('entry.activity.ariaIdle')
				}
				onClick={() => trackNavItemClicked({ item_key: 'agents', source: 'footer' })}
				className="mx-auto hidden size-10 place-items-center rounded-[10px] border border-sidebar-border transition-colors duration-150 hover:bg-sidebar-accent group-data-[collapsible=icon]:grid"
			>
				{/* v3 rail: the tile is just the liveness dot, no number. Working is a
				    filled green dot; idle is a hollow ring, so the state does not rest on
				    colour alone. */}
				<span
					aria-hidden="true"
					className={cn(
						'size-2 rounded-full',
						isWorking
							? 'bg-success motion-safe:animate-pulse'
							: 'border border-border-strong bg-transparent',
					)}
				/>
			</Link>
			<Link
				to="/$workspaceId/agents"
				params={{ workspaceId }}
				data-testid="sidebar-activity"
				title={t('entry.activity.viewAll')}
				onClick={() => {
					// Agents left the nav list in v2 — this row is its only entry
					// point, so it emits the same `nav_item_clicked` event the nav
					// entry used to, keeping the footer-CTR series continuous.
					trackNavItemClicked({ item_key: 'agents', source: 'footer' })
					setOpenMobile(false)
				}}
				className="flex h-9 items-center gap-2.5 rounded-[10px] border border-sidebar-border px-2.5 transition-colors duration-150 hover:bg-sidebar-accent group-data-[collapsible=icon]:hidden"
			>
				<span
					aria-hidden="true"
					className={cn(
						'size-2 flex-none rounded-full',
						isWorking ? 'bg-success' : 'bg-border-strong',
					)}
				/>
				<span className="flex min-w-0 flex-1 items-baseline gap-2">
					<span className="truncate text-[12.5px] font-semibold text-sidebar-foreground">
						{isWorking
							? t('entry.activity.working', { count: agentCount })
							: t('entry.activity.idle')}
					</span>
					<span className="truncate text-[11.5px] text-muted-foreground">
						{sessionsLabel(sessionCount)}
					</span>
				</span>
				<ChevronRight aria-hidden="true" className="size-2.5 flex-none text-muted-foreground" />
			</Link>
		</>
	)
}

function SidebarActivityLoading() {
	return (
		<div
			data-testid="sidebar-activity-loading"
			className="flex items-center gap-[9px] px-2.5 py-2 group-data-[collapsible=icon]:hidden"
		>
			<Skeleton className="size-[22px] flex-none rounded-full" />
			<span className="min-w-0 flex-1">
				<Skeleton className="h-3 w-24" />
				<Skeleton className="mt-1 h-2.5 w-20" />
			</span>
		</div>
	)
}
