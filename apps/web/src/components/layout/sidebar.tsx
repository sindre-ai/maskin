import { TrialCard } from '@/components/billing/trial-card'
import { UnreadBadge } from '@/components/shared/unread-badge'
import { Button } from '@/components/ui/button'
import {
	Sidebar,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarHeader,
	SidebarMenu,
	SidebarRail,
	SidebarTrigger,
} from '@/components/ui/sidebar'
import { useChatUnreadCount } from '@/hooks/use-chat-unread'
import { useForYou } from '@/hooks/use-for-you'
import {
	CHATS_ROUTE,
	CORE_NAV_ITEMS,
	FOR_YOU_ROUTE,
	type NavItemDef,
	OBJECTS_NAV_ITEM,
	useHasObjectsNavItem,
} from '@/lib/nav-items'
import { PUBLIC_MARKETPLACE_URL } from '@/lib/public-site'
import { useWorkspace } from '@/lib/workspace-context'
import { Link } from '@tanstack/react-router'
import { Plus, Store } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { NavUser } from './nav-user'
import { SidebarActivity } from './sidebar-activity'
import { SidebarNavItem } from './sidebar-nav-item'
import { WhatsNewCard } from './whats-new-card'
import { WorkspaceSwitcher } from './workspace-switcher'

// `navSecondaryDefs` (Marketplace) from the mockup. Agents and Triggers are
// deliberately absent: Agents is reached through the working-agents card in
// the footer, triggers through the "Not tied to a loop" group on Loops. Both
// routes stay mounted, so deep links and bookmarks keep resolving.
const marketplaceItem: NavItemDef = {
	key: 'marketplace',
	label: 'Marketplace',
	to: '/$workspaceId/marketplace',
	icon: Store,
	// The public marketplace on the website is the one catalogue; the in-app page stays mounted for now.
	href: PUBLIC_MARKETPLACE_URL,
}

export function AppSidebar(props: React.ComponentProps<typeof Sidebar>) {
	const { t } = useTranslation()
	const { workspaceId } = useWorkspace()
	const hasObjectTypes = useHasObjectsNavItem()
	// The badge counts what the For You page lists (the Chief of Staff's curated items),
	// not every unread mention, so the two always agree.
	const { data: forYou } = useForYou(workspaceId)
	const unreadCount = forYou?.items.length ?? 0
	const chatUnread = useChatUnreadCount(workspaceId)

	const navItems = useMemo(
		() => [...CORE_NAV_ITEMS, ...(hasObjectTypes ? [OBJECTS_NAV_ITEM] : [])],
		[hasObjectTypes],
	)

	return (
		<Sidebar collapsible="icon" {...props}>
			<SidebarHeader className="p-2.5 pb-0 group-data-[collapsible=icon]:p-2">
				{/* v2 pairs the workspace name with an explicit collapse control
				    (mockup line 62). SidebarRail still handles the drag edge; this
				    is the discoverable affordance. It has no place on the rail
				    itself — there the top toggle button expands the sidebar. */}
				<div className="flex items-center gap-1">
					<div className="min-w-0 flex-1">
						<WorkspaceSwitcher />
					</div>
					{/* Named for what it does here, not the generic primitive label —
					    the SidebarRail is also in the tree and also toggles, and two
					    controls sharing one accessible name is ambiguous to a screen
					    reader (and to any role-based query). */}
					<SidebarTrigger
						aria-label={t('nav.collapseSidebar')}
						title={t('nav.collapseSidebar')}
						className="size-[30px] shrink-0 rounded-lg text-muted-foreground hover:text-foreground group-data-[collapsible=icon]:hidden"
					/>
				</div>
			</SidebarHeader>
			<SidebarContent>
				<SidebarGroup className="px-2.5 py-2">
					<SidebarMenu className="gap-0">
						{navItems.map((item) => (
							<SidebarNavItem key={item.to} item={item} source="top-nav">
								{item.to === FOR_YOU_ROUTE && (
									<>
										<UnreadBadge
											count={unreadCount}
											variant="plain"
											className="ml-auto group-data-[collapsible=icon]:hidden"
										/>
										<CollapsedUnreadDot count={unreadCount} />
									</>
								)}
								{item.to === CHATS_ROUTE && (
									<>
										<UnreadBadge
											count={chatUnread.count}
											overflow={chatUnread.hasMore}
											variant="plain"
											className="ml-auto group-data-[collapsible=icon]:hidden"
										/>
										<CollapsedUnreadDot count={chatUnread.count} />
									</>
								)}
							</SidebarNavItem>
						))}
					</SidebarMenu>
					{/* v3: a filled New chat button sits under the nav. On the icon rail it
					    shrinks to its plus. */}
					<Button
						asChild
						className="mt-2.5 h-9 w-full justify-start gap-2.5 rounded-[9px] px-2.5 text-[13.5px] font-semibold group-data-[collapsible=icon]:size-9 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0"
					>
						<Link
							to="/$workspaceId/chats/new"
							params={{ workspaceId }}
							search={{}}
							aria-label={t('nav.newChat')}
							title={t('nav.newChat')}
						>
							<Plus size={17} strokeWidth={2.4} aria-hidden />
							<span className="group-data-[collapsible=icon]:hidden">{t('nav.newChat')}</span>
						</Link>
					</Button>
				</SidebarGroup>
			</SidebarContent>
			<SidebarFooter className="gap-1.5 px-2.5 pt-2.5 pb-5">
				<WhatsNewCard />
				<TrialCard workspaceId={workspaceId} />
				<SidebarMenu className="gap-0">
					<SidebarNavItem item={marketplaceItem} source="footer" />
				</SidebarMenu>
				<SidebarActivity workspaceId={workspaceId} />
				<NavUser />
			</SidebarFooter>
			<SidebarRail />
		</Sidebar>
	)
}

// The icon rail has no room for a numeral, so unread collapses to a 6px brand
// dot on the tile (v3 rail `rd`), on every entry that carries a count (For you
// and Chats). Hidden when the sidebar is expanded, where the numeral carries
// the same signal with more precision.
function CollapsedUnreadDot({ count }: { count: number }) {
	if (count <= 0) return null
	return (
		<span
			aria-hidden="true"
			className="absolute right-1 top-1 hidden size-1.5 rounded-full bg-brand group-data-[collapsible=icon]:block"
		/>
	)
}
