import { z } from 'zod'

/** The languages the product has text for. More can be added later; none beyond these ship now. */
export const UI_LANGUAGES = ['da', 'en'] as const
export type UiLanguage = (typeof UI_LANGUAGES)[number]

/** What a person can save. null (or left out) means Device: follow the browser or phone language. */
export const languageChoiceSchema = z.enum(UI_LANGUAGES)
export type LanguageChoice = UiLanguage | null

export const DEFAULT_UI_LANGUAGE: UiLanguage = 'en'

/** "da-DK", "da_DK", "DA" -> "da". Anything that is not a language tag gives null. */
export function primaryLanguageSubtag(tag: string | null | undefined): string | null {
	if (!tag) return null
	const match = /^([a-zA-Z]{2,3})(?:[-_]|$)/.exec(tag.trim())
	return match?.[1] ? match[1].toLowerCase() : null
}

/**
 * The language the interface shows. A saved choice wins. Device (null) looks at the device
 * languages in order of preference and takes the first one we have text for; if none, English.
 */
export function resolveUiLanguage(
	choice: LanguageChoice | undefined,
	deviceLanguages: ReadonlyArray<string> = [],
): UiLanguage {
	if (choice && (UI_LANGUAGES as readonly string[]).includes(choice)) return choice
	for (const tag of deviceLanguages) {
		const subtag = primaryLanguageSubtag(tag)
		if (subtag && (UI_LANGUAGES as readonly string[]).includes(subtag)) return subtag as UiLanguage
	}
	return DEFAULT_UI_LANGUAGE
}
