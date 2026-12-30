// Extra "Go to" destinations beyond the main views: every Settings sub-page and
// Triggers. Typing a page name ("keychain") adds a "Settings › Keychain" row.

import i18n from '@/lib/i18n'
import { matches } from './ranking'

export const SETTINGS_ROWS_MAX = 4

export interface SettingsPage {
	label: string
	/** Path below the workspace, e.g. "settings/keychain". */
	path: string
	/** Extra words that find this page, e.g. its pre-rename name. */
	keywords?: string[]
	/** Only shown in settings.tsx for enterprise workspaces, so only offered there. */
	enterpriseOnly?: boolean
}

export const SETTINGS_PAGES: SettingsPage[] = [
	{ label: 'General', path: 'settings' },
	{
		label: 'Item types',
		path: 'settings/objects',
		keywords: ['objects', 'object', 'items'],
	},
	{ label: 'Members', path: 'settings/members' },
	{ label: 'Integrations', path: 'settings/integrations' },
	{ label: 'Extensions', path: 'settings/extensions' },
	{ label: 'Skills', path: 'settings/skills' },
	{ label: 'MCP', path: 'settings/mcp' },
	{ label: 'Billing', path: 'settings/billing' },
	{ label: 'Keys', path: 'settings/keys', enterpriseOnly: true },
	{ label: 'Keychain', path: 'settings/keychain' },
]

export const TRIGGERS_PAGE = { title: 'Triggers', path: 'triggers' }

export interface GoToEntry {
	title: string
	path: string
}

// The settings pages that already have a name in the interface language, by path.
const PAGE_NAME_KEYS: Record<string, string> = {
	settings: 'area:access.nav.general',
	'settings/objects': 'area:access.nav.itemTypes',
	'settings/members': 'area:access.nav.members',
	'settings/integrations': 'area:access.nav.integrations',
	'settings/extensions': 'leftovers:entry.header.extensions',
	'settings/skills': 'area:access.nav.skills',
	'settings/billing': 'area:access.nav.billing',
	'settings/keys': 'area:access.nav.keys',
	'settings/keychain': 'area:access.nav.keychain',
}

/** The page's name in the interface language. Pages without wording (MCP) show as written. */
export function settingsPageName(page: SettingsPage): string {
	const key = PAGE_NAME_KEYS[page.path]
	return key ? i18n.t(key, { defaultValue: page.label }) : page.label
}

export function settingsTitle(page: SettingsPage): string {
	return i18n.t('leftovers:sweep.palette.settingsPage', { page: settingsPageName(page) })
}

/** Settings pages whose name matches the query, at most four. Empty for an empty query. */
export function matchSettingsPages(
	query: string,
	{ enterprise = false }: { enterprise?: boolean } = {},
): GoToEntry[] {
	if (!query.trim()) return []
	return SETTINGS_PAGES.filter(
		(page) =>
			(enterprise || !page.enterpriseOnly) &&
			matches(query, page.label, settingsPageName(page), ...(page.keywords ?? [])),
	)
		.slice(0, SETTINGS_ROWS_MAX)
		.map((page) => ({ title: settingsTitle(page), path: page.path }))
}
