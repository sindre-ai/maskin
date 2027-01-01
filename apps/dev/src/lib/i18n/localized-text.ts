import type { UiLanguage } from '@maskin/shared'

/** A card's words in a given language. */
export type CardText = { headline: string; rationale: string }

/**
 * Adds a card's words to an alert: the English text from the same builder, for logs and for an
 * owner whose language is English, plus the builder itself so each owner gets their own language.
 */
export function withLocalizedText<T extends object>(
	base: T,
	text: (language: UiLanguage) => CardText,
): T & CardText & { localized: (language: UiLanguage) => CardText } {
	return { ...base, ...text('en'), localized: text }
}
