import sharedEn from '@maskin/shared/i18n/shared.en.json'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import agentsEn from '../../locales/agents.en.json'
import chatsEn from '../../locales/chats.en.json'
import filereviewEn from '../../locales/filereview.en.json'
import filesEn from '../../locales/files.en.json'
import fileviewEn from '../../locales/fileview.en.json'
import leftoversEn from '../../locales/leftovers.en'
import objectsEn from '../../locales/objects.en.json'
import searchEn from '../../locales/search.en.json'
import webEn from '../../locales/web.en.json'
import { getUiLanguage, onUiLanguageChange } from '../ui-language'

// Namespaces. "agents" is the wording of the agents, flows, triggers and sessions screens
// (its own file, so that area stays separate). "chats" is the chat screens' own wording. "objects"
// is the For You and object screens (bets, tasks, insights, knowledge, lists, comments). The files
// and search area has four more, each its own file so people working on them never touch the same
// one: "files" (the list, tags, upload, actions), "fileview" (the viewer), "filereview" (review and
// comments on a file) and "search" (the search page and the command palette). "web" is the text
// only the web app shows; "shared" is the wording web and the iPhone app both show
// (packages/shared/i18n), so the two do not drift. Keys are flat and the separator is off, so a key
// like "action.save" is looked up as one string.
export const DEFAULT_NS = 'web'
// "area" is the wording of integrations, billing and the Settings pages beyond General. It is
// written as one small file per page group in locales/area/ (area/<group>.en.json and
// area/<group>.da.json), merged here, so people working on different groups never touch the
// same file. Keys are prefixed with the group name.
export const AREA_NS = 'area'

const areaEn = mergeFragments(
	import.meta.glob<Record<string, string>>('../../locales/area/*.en.json', {
		eager: true,
		import: 'default',
	}),
)
const areaDaLoaders = import.meta.glob<Record<string, string>>('../../locales/area/*.da.json', {
	import: 'default',
})

function mergeFragments(files: Record<string, Record<string, string>>): Record<string, string> {
	return Object.assign({}, ...Object.values(files))
}

function syncDocument(language: string): void {
	if (typeof document !== 'undefined') document.documentElement.lang = language
}

// English is bundled (it is the fallback and the default). Danish is its own chunk, fetched only
// when Danish is shown, so English people never download it.
async function loadDanish(): Promise<void> {
	if (i18n.hasResourceBundle('da', 'web') && i18n.hasResourceBundle('da', AREA_NS)) return
	const [
		web,
		chats,
		objects,
		agents,
		files,
		fileview,
		filereview,
		search,
		leftovers,
		shared,
		area,
	] = await Promise.all([
		import('../../locales/web.da.json'),
		import('../../locales/chats.da.json'),
		import('../../locales/objects.da.json'),
		import('../../locales/agents.da.json'),
		import('../../locales/files.da.json'),
		import('../../locales/fileview.da.json'),
		import('../../locales/filereview.da.json'),
		import('../../locales/search.da.json'),
		import('../../locales/leftovers.da'),
		import('@maskin/shared/i18n/shared.da.json'),
		Promise.all(Object.values(areaDaLoaders).map((load) => load())),
	])
	i18n.addResourceBundle('da', 'web', web.default)
	i18n.addResourceBundle('da', 'chats', chats.default)
	i18n.addResourceBundle('da', 'objects', objects.default)
	i18n.addResourceBundle('da', 'agents', agents.default)
	i18n.addResourceBundle('da', 'files', files.default)
	i18n.addResourceBundle('da', 'fileview', fileview.default)
	i18n.addResourceBundle('da', 'filereview', filereview.default)
	i18n.addResourceBundle('da', 'search', search.default)
	i18n.addResourceBundle('da', 'leftovers', leftovers.default)
	i18n.addResourceBundle('da', 'shared', shared.default)
	i18n.addResourceBundle('da', AREA_NS, Object.assign({}, ...area))
}

async function showLanguage(wanted: string): Promise<void> {
	let language = wanted
	try {
		if (wanted === 'da') await loadDanish()
	} catch {
		// The chunk did not load (offline, stale build): stay in English rather than show keys.
		language = 'en'
	}
	await i18n.changeLanguage(language)
	syncDocument(language)
}

void i18n.use(initReactI18next).init({
	resources: {
		en: {
			web: webEn,
			chats: chatsEn,
			objects: objectsEn,
			agents: agentsEn,
			files: filesEn,
			fileview: fileviewEn,
			filereview: filereviewEn,
			search: searchEn,
			leftovers: leftoversEn,
			shared: sharedEn,
			[AREA_NS]: areaEn,
		},
	},
	lng: 'en',
	fallbackLng: 'en',
	supportedLngs: ['da', 'en'],
	defaultNS: DEFAULT_NS,
	ns: [
		'web',
		'chats',
		'objects',
		'agents',
		'files',
		'fileview',
		'filereview',
		'search',
		'leftovers',
		'shared',
		AREA_NS,
	],
	keySeparator: false,
	nsSeparator: ':',
	interpolation: { escapeValue: false },
	returnNull: false,
})

/** Resolves once the first language is ready, so main.tsx can render without a flash of English. */
export const i18nReady: Promise<void> = showLanguage(getUiLanguage())

onUiLanguageChange((language) => {
	void showLanguage(language)
})

export default i18n
