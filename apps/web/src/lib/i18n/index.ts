import sharedDa from '@maskin/shared/i18n/shared.da.json'
import sharedEn from '@maskin/shared/i18n/shared.en.json'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import webDa from '../../locales/web.da.json'
import webEn from '../../locales/web.en.json'
import { getUiLanguage, onUiLanguageChange } from '../ui-language'

// Two namespaces. "web" is the text only the web app shows; "shared" is the wording web and the
// iPhone app both show (packages/shared/i18n), so the two do not drift. Keys are flat and the
// separator is off, so a key like "action.save" is looked up as one string.
export const DEFAULT_NS = 'web'

function syncDocument(language: string): void {
	if (typeof document !== 'undefined') document.documentElement.lang = language
}

void i18n.use(initReactI18next).init({
	resources: {
		da: { web: webDa, shared: sharedDa },
		en: { web: webEn, shared: sharedEn },
	},
	lng: getUiLanguage(),
	fallbackLng: 'en',
	supportedLngs: ['da', 'en'],
	defaultNS: DEFAULT_NS,
	ns: ['web', 'shared'],
	keySeparator: false,
	nsSeparator: ':',
	interpolation: { escapeValue: false },
	returnNull: false,
})

syncDocument(getUiLanguage())
onUiLanguageChange((language) => {
	void i18n.changeLanguage(language)
	syncDocument(language)
})

export default i18n
