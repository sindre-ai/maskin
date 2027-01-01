import {
	type LanguageChoice,
	type UiLanguage,
	languageChoiceSchema,
	resolveUiLanguage,
} from '@maskin/shared'

// The language the interface shows, resolved from the saved choice (or the browser when the
// choice is Device). The choice is kept in this browser so the very first paint is already in the
// right language, and it is overwritten by the choice saved on the person once that loads (see
// LanguageSync). No i18next in here: analytics and the router read it without loading the library.
const CHOICE_KEY = 'maskin-language'

type Listener = (language: UiLanguage) => void
const listeners = new Set<Listener>()

function readChoice(): LanguageChoice {
	try {
		const parsed = languageChoiceSchema.safeParse(localStorage.getItem(CHOICE_KEY))
		return parsed.success ? parsed.data : null
	} catch {
		return null
	}
}

let choice: LanguageChoice = readChoice()

export function browserLanguages(): string[] {
	if (typeof navigator === 'undefined') return []
	return navigator.languages?.length ? [...navigator.languages] : [navigator.language]
}

/** The saved choice: 'da', 'en', or null for Device. */
export function getLanguageChoice(): LanguageChoice {
	return choice
}

export function getUiLanguage(): UiLanguage {
	return resolveUiLanguage(choice, browserLanguages())
}

/** Remember a choice in this browser and tell the listeners the interface language may have changed. */
export function setLanguageChoice(next: LanguageChoice): void {
	choice = next
	try {
		if (next) localStorage.setItem(CHOICE_KEY, next)
		else localStorage.removeItem(CHOICE_KEY)
	} catch {
		// No storage: the choice lasts for this page only.
	}
	const language = getUiLanguage()
	for (const listener of listeners) listener(language)
}

export function onUiLanguageChange(listener: Listener): () => void {
	listeners.add(listener)
	return () => {
		listeners.delete(listener)
	}
}

/**
 * The locale for Intl and toLocale*String calls. Danish gives da-DK (day first, 24 hour clock,
 * 1.234,50). English keeps the locale the call site used before (pass it, or nothing for the
 * browser's own), so English people see no change.
 */
export function uiLocale(englishLocale?: string): string | undefined {
	return getUiLanguage() === 'da' ? 'da-DK' : englishLocale
}
