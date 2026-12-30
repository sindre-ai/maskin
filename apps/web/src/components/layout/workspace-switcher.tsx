import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
	SidebarMenu,
	SidebarMenuButton,
	SidebarMenuItem,
	useSidebar,
} from '@/components/ui/sidebar'
import { Skeleton } from '@/components/ui/skeleton'
import { useWorkspaces } from '@/hooks/use-workspaces'
import {
	trackSidebarWorkspaceSwitcherDismissedImmediately,
	trackSidebarWorkspaceSwitcherOpenAttempted,
	trackSidebarWorkspaceSwitcherOpened,
} from '@/lib/analytics'
import type { WorkspaceWithRole } from '@/lib/api'
import { cn } from '@/lib/cn'
import i18n from '@/lib/i18n'
import { queryKeys } from '@/lib/query-keys'
import { useWorkspace } from '@/lib/workspace-context'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { Check, ChevronDown, PanelLeft } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getActorAvatarPaletteClass } from '../shared/actor-avatar'
import { NewWorkspaceDialog } from './new-workspace-dialog'

// A menu that closes within this long of opening was dismissed by something
// other than the user (the tap that opened it, or an ancestor layer).
const DISMISSED_IMMEDIATELY_MS = 200

// v2 labels a workspace by how many people are in it, not by the caller's role
// (mockup line 55's `w.sub`) — the menu is for picking a room, and "owner"
// says nothing about which room this is.
export function membersLabel(count: number): string {
	if (count <= 1) return i18n.t('entry.switcher.justYou', { ns: 'leftovers' })
	return i18n.t('entry.switcher.members', { ns: 'leftovers', count })
}

export function WorkspaceSwitcher() {
	const { t } = useTranslation('leftovers')
	const { workspace, workspaceId } = useWorkspace()
	const { data: workspaces, isLoading, isError, refetch } = useWorkspaces()
	const { isMobile, setOpenMobile, state, toggleSidebar } = useSidebar()
	const navigate = useNavigate()
	const queryClient = useQueryClient()
	const [createOpen, setCreateOpen] = useState(false)
	const openedAtRef = useRef<number | null>(null)
	// Pointer type of the tap on the trigger, read when the menu opens (onOpenChange has no event).
	const pointerTypeRef = useRef<string | null>(null)

	const currentFromList = workspaces?.find((ws) => ws.id === workspaceId)
	const displayName = currentFromList?.name ?? workspace?.name ?? workspaceId
	const initial = displayName.charAt(0).toUpperCase()
	// On the rail the top button is the expand affordance, not the menu. It
	// shows the sidebar toggle icon rather than the workspace initial, so the
	// control reads as what it does. The workspace list has nowhere to render
	// at 60px wide, so opening it there would be a dead end.
	// Mobile is excluded: the sidebar is a Sheet, always at full width.
	const isRail = state === 'collapsed' && !isMobile

	function dropWorkspaceScopedCaches(id: string) {
		queryClient.removeQueries({ queryKey: queryKeys.objects.all(id) })
		queryClient.removeQueries({ queryKey: queryKeys.bets.all(id) })
		queryClient.removeQueries({ queryKey: queryKeys.actors.all(id) })
		queryClient.removeQueries({ queryKey: queryKeys.relationships.all(id) })
		queryClient.removeQueries({ queryKey: queryKeys.triggers.all(id) })
		queryClient.removeQueries({ queryKey: queryKeys.integrations.all(id) })
		queryClient.removeQueries({ queryKey: queryKeys.notifications.all(id) })
		queryClient.removeQueries({ queryKey: queryKeys.workspaceSkills.all(id) })
		queryClient.removeQueries({ queryKey: queryKeys.sessions.all(id) })
		queryClient.removeQueries({ queryKey: queryKeys.imports.all(id) })
		queryClient.removeQueries({ queryKey: queryKeys.files.all(id) })
		queryClient.removeQueries({ queryKey: queryKeys.subscriptions.unread(id) })
		queryClient.removeQueries({ queryKey: queryKeys.userDisplaySettings.list(id) })
		queryClient.removeQueries({ queryKey: queryKeys.installedLoops.all(id) })
		queryClient.removeQueries({ queryKey: queryKeys.marketplaceItems.installed(id) })
		queryClient.removeQueries({ queryKey: queryKeys.claudeOauth.status(id) })
		queryClient.removeQueries({ queryKey: queryKeys.events.history(id) })
	}

	function handleSelect(target: WorkspaceWithRole) {
		setOpenMobile(false)
		if (target.id === workspaceId) return
		dropWorkspaceScopedCaches(workspaceId)
		navigate({ to: '/$workspaceId', params: { workspaceId: target.id } })
	}

	// The initial tile leads the row in v11 (24px).
	const label = (
		<>
			<div className="flex aspect-square size-6 shrink-0 items-center justify-center rounded-[7px] bg-brand-subtle text-xs font-bold text-brand-subtle-foreground">
				{initial}
			</div>
			<span className="truncate text-[13px] font-semibold group-data-[collapsible=icon]:hidden">
				{isLoading ? (
					<Skeleton
						className="inline-block h-3 w-24 align-middle"
						data-testid="workspace-pill-skeleton"
					/>
				) : isError ? (
					workspaceId
				) : (
					displayName
				)}
			</span>
			<ChevronDown className="ml-auto size-2.5 shrink-0 text-muted-foreground group-data-[collapsible=icon]:hidden" />
		</>
	)

	if (isRail) {
		return (
			<SidebarMenu>
				<SidebarMenuItem>
					<SidebarMenuButton
						tooltip={t('entry.switcher.expand')}
						aria-label={t('entry.switcher.expand')}
						onClick={toggleSidebar}
					>
						<PanelLeft />
					</SidebarMenuButton>
				</SidebarMenuItem>
			</SidebarMenu>
		)
	}

	return (
		<SidebarMenu>
			<SidebarMenuItem>
				<DropdownMenu
					onOpenChange={(open) => {
						if (open) {
							openedAtRef.current = performance.now()
							trackSidebarWorkspaceSwitcherOpened({
								workspaceId,
								pointerType: pointerTypeRef.current ?? 'unknown',
							})
							pointerTypeRef.current = null
							return
						}
						pointerTypeRef.current = null
						const openMs =
							openedAtRef.current === null ? null : performance.now() - openedAtRef.current
						openedAtRef.current = null
						if (openMs !== null && openMs < DISMISSED_IMMEDIATELY_MS) {
							trackSidebarWorkspaceSwitcherDismissedImmediately({
								workspaceId,
								openMs: Math.round(openMs),
							})
						}
					}}
				>
					<DropdownMenuTrigger
						asChild
						onPointerDown={(e) => {
							pointerTypeRef.current = e.pointerType
							trackSidebarWorkspaceSwitcherOpenAttempted({
								workspaceId,
								pointerType: e.pointerType,
							})
						}}
					>
						<SidebarMenuButton
							tooltip={displayName}
							aria-label={t('entry.switcher.switch', { name: displayName })}
							className="h-10 gap-2.5 rounded-[9px] px-2 data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"
						>
							{label}
						</SidebarMenuButton>
					</DropdownMenuTrigger>
					<DropdownMenuContent
						className="w-[--radix-dropdown-menu-trigger-width] min-w-[260px]"
						side="bottom"
						align="start"
						sideOffset={4}
					>
						<DropdownMenuLabel className="px-2 py-1 text-xs font-semibold text-muted-foreground">
							{t('entry.switcher.workspaces')}
						</DropdownMenuLabel>
						{isLoading ? (
							<DropdownMenuItem disabled>
								<Skeleton className="h-4 w-32" />
							</DropdownMenuItem>
						) : isError ? (
							<DropdownMenuItem onSelect={() => refetch()} className="gap-2 text-muted-foreground">
								<span className="truncate">{t('entry.switcher.loadFailed')}</span>
							</DropdownMenuItem>
						) : !workspaces || workspaces.length === 0 ? (
							<DropdownMenuItem disabled>
								<Check className="mr-2 size-4" />
								<span className="truncate">{displayName}</span>
							</DropdownMenuItem>
						) : (
							workspaces.map((ws) => {
								const isCurrent = ws.id === workspaceId
								return (
									<DropdownMenuItem
										key={ws.id}
										onSelect={() => handleSelect(ws)}
										className="gap-2 max-md:min-h-11"
									>
										{/* v3: a plain list, the current workspace ticked on the left. */}
										<span className="flex size-4 shrink-0 items-center justify-center">
											{isCurrent && <Check className="size-3.5 text-brand" />}
										</span>
										<span className="truncate text-[13px]">{ws.name}</span>
									</DropdownMenuItem>
								)
							})
						)}
						<DropdownMenuSeparator />
						{/* The dialog is rendered outside the menu, so the menu has to be
						    allowed to close first — opening on the next frame keeps Radix
						    from restoring focus to the trigger over the open dialog. */}
						<DropdownMenuItem
							onSelect={() => {
								setOpenMobile(false)
								requestAnimationFrame(() => setCreateOpen(true))
							}}
							className="gap-2 pl-8 text-[13px] text-muted-foreground max-md:min-h-11"
						>
							<span className="truncate">{t('entry.switcher.new')}</span>
						</DropdownMenuItem>
						{/* Closing the drawer is not cosmetic on mobile: the sidebar is a
						    modal Sheet, so leaving it open after navigating parks an
						    overlay and `body { pointer-events: none }` over the page the
						    user just asked for — every tap after that does nothing.
						    handleSelect above closes it for the same reason. */}
						<DropdownMenuItem
							onSelect={() => {
								setOpenMobile(false)
								navigate({ to: '/$workspaceId/settings', params: { workspaceId } })
							}}
							className="gap-2 pl-8 text-[13px] text-muted-foreground max-md:min-h-11"
						>
							<span className="truncate">{t('entry.switcher.settings')}</span>
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
				<NewWorkspaceDialog open={createOpen} onOpenChange={setCreateOpen} />
			</SidebarMenuItem>
		</SidebarMenu>
	)
}
