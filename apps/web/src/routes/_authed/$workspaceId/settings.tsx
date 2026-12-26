import { PageHeader } from '@/components/layout/page-header'
import { SettingsPageTitle } from '@/components/settings/settings-page-title'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { cn } from '@/lib/cn'
import { useWorkspace } from '@/lib/workspace-context'
import { Link, Outlet, createFileRoute, useMatchRoute } from '@tanstack/react-router'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/_authed/$workspaceId/settings')({
	component: SettingsLayout,
})

interface SettingsNavItem {
	/** Key of the label in the area wording; the label is translated when it is drawn. */
	labelKey: string
	to:
		| '/$workspaceId/settings'
		| '/$workspaceId/settings/objects'
		| '/$workspaceId/settings/members'
		| '/$workspaceId/settings/integrations'
		| '/$workspaceId/settings/extensions'
		| '/$workspaceId/settings/skills'
		| '/$workspaceId/settings/mcp'
		| '/$workspaceId/settings/autonomy'
		| '/$workspaceId/settings/billing'
		| '/$workspaceId/settings/notifications'
		| '/$workspaceId/settings/keys'
		| '/$workspaceId/settings/keychain'
		| '/$workspaceId/settings/trash'
	exact?: boolean
}

// Grouped as in the v11 mockup: what belongs to the workspace, what shapes the
// agents, and how access is granted.
const WORKSPACE_NAV: SettingsNavItem[] = [
	{ labelKey: 'access.nav.general', to: '/$workspaceId/settings', exact: true },
	{ labelKey: 'access.nav.members', to: '/$workspaceId/settings/members' },
	{ labelKey: 'access.nav.integrations', to: '/$workspaceId/settings/integrations' },
	{ labelKey: 'access.nav.billing', to: '/$workspaceId/settings/billing' },
	{ labelKey: 'access.nav.notifications', to: '/$workspaceId/settings/notifications' },
]
const AGENTS_NAV: SettingsNavItem[] = [
	{ labelKey: 'access.nav.skills', to: '/$workspaceId/settings/skills' },
	{ labelKey: 'access.nav.itemTypes', to: '/$workspaceId/settings/objects' },
]
const ACCESS_NAV: SettingsNavItem[] = [
	{ labelKey: 'access.nav.keysAndMcp', to: '/$workspaceId/settings/mcp' },
]

// The one autonomy page is listed only while its flag is on. The route reads the flag too.
const autonomyNavItem: SettingsNavItem = {
	labelKey: 'access.nav.autonomy',
	to: '/$workspaceId/settings/autonomy',
}

// Keys is listed only for workspaces holding the `byollm_allowed` ops grant —
// for everyone else the page has no content to show. It stays a real route
// regardless, because onboarding and the failed-session card both deep-link it.
const keysNavItem: SettingsNavItem = {
	labelKey: 'access.nav.keys',
	to: '/$workspaceId/settings/keys',
}

// Keychain is listed only while its flag is on. The Keychain routes read the flag
// themselves, so a typed-in URL answers not found when it is off.
const keychainNavItem: SettingsNavItem = {
	labelKey: 'access.nav.keychain',
	to: '/$workspaceId/settings/keychain',
}

const trashNavItem: SettingsNavItem = {
	labelKey: 'access.nav.trash',
	to: '/$workspaceId/settings/trash',
}

function SettingsLayout() {
	const { t } = useTranslation('area')
	useDocumentTitle(t('access.settings.title'))
	const { workspace, workspaceId } = useWorkspace()
	const matchRoute = useMatchRoute()
	const autonomyEnabled = useFeatureFlag('mandates-page')
	const isGeneral = !!matchRoute({ to: '/$workspaceId/settings', params: { workspaceId } })
	const groups: { key: string; label: string; items: SettingsNavItem[] }[] = [
		{
			key: 'workspace',
			label: t('access.nav.group.workspace'),
			items: [...WORKSPACE_NAV, trashNavItem],
		},
		{ key: 'agents', label: t('access.nav.group.agents'), items: AGENTS_NAV },
		{
			key: 'access',
			label: t('access.nav.group.access'),
			items: [
				...(autonomyEnabled ? [autonomyNavItem] : []),
				...ACCESS_NAV,
				keychainNavItem,
				...(workspace?.enterprise ? [keysNavItem] : []),
			],
		},
	]
	const isItemActive = (item: SettingsNavItem) =>
		item.exact
			? !!matchRoute({ to: item.to, params: { workspaceId } })
			: !!matchRoute({ to: item.to, params: { workspaceId }, fuzzy: true })
	const activeTo = groups.flatMap((group) => group.items).find(isItemActive)?.to
	const activeRef = useRef<HTMLAnchorElement>(null)

	// On a narrow screen the nav is a scrolling strip; keep the active item in view.
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the active item changes
	useEffect(() => {
		activeRef.current?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
	}, [activeTo])

	return (
		<div className="mx-auto w-full max-w-6xl">
			{/* The screen's <h1> belongs to the shared top nav, not the page body. */}
			{/* On a sub-page the crumb leaf is the page's own label (Settings › Integrations); a
			    "Settings" title here would name the leaf "Settings" a second time. */}
			<PageHeader
				title={isGeneral ? t('access.settings.title') : undefined}
				hideTitle={isGeneral}
			/>
			<div className="grid grid-cols-[minmax(0,1fr)] gap-x-8 gap-y-4 md:grid-cols-[200px_minmax(0,1fr)]">
				<nav aria-label={t('access.settings.sections')} className="min-w-0 md:col-start-1 md:pt-1">
					<div className="flex gap-4 overflow-x-auto pb-2 md:flex-col md:gap-5 md:pb-0">
						{groups.map((group) => (
							<div key={group.key} className="flex shrink-0 flex-col gap-0.5 md:shrink">
								<div className="px-3 pb-1 text-xs font-semibold text-muted-foreground">
									{group.label}
								</div>
								<ul className="flex gap-0.5 md:flex-col">
									{group.items.map((item) => {
										const isActive = item.to === activeTo
										return (
											<li key={item.to}>
												<Link
													ref={isActive ? activeRef : undefined}
													to={item.to}
													params={{ workspaceId }}
													className={cn(
														'block whitespace-nowrap rounded-[10px] px-3 py-2 text-sm transition-colors max-md:flex max-md:min-h-11 max-md:items-center',
														isActive
															? 'bg-secondary font-bold text-foreground'
															: 'font-medium text-muted-foreground hover:bg-secondary hover:text-foreground',
													)}
												>
													{t(item.labelKey)}
												</Link>
											</li>
										)
									})}
								</ul>
							</div>
						))}
					</div>
				</nav>
				<div className="min-w-0 md:col-start-2">
					{isGeneral && <SettingsPageTitle title={t('access.settings.title')} />}
					<Outlet />
				</div>
			</div>
		</div>
	)
}
