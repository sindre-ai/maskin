import type { UiLanguage } from '@maskin/shared'
import { daTexts } from './texts.da'
import { type TextKey, enTexts } from './texts.en'

type PluralBase<K> = K extends `${infer Base}_one` ? Base : never

/** A key to ask for: any text key, or the base of a plural pair (digest.need for digest.need_one and _other). */
export type MessageKey = TextKey | PluralBase<TextKey>

const TEXTS: Record<UiLanguage, Record<string, string>> = { en: enTexts, da: daTexts }

type Slots = Record<string, string | number>

/**
 * One line of product text in the person's language. A slot is {{name}}. For a plural pair, ask
 * for the base key and pass count: the form is picked with the language's own plural rule
 * (English and Danish both have exactly one and other).
 */
export function t(language: UiLanguage, key: MessageKey, slots: Slots = {}): string {
	const table = TEXTS[language] ?? TEXTS.en
	const english = TEXTS.en
	let text = table[key] ?? english[key]
	if (typeof slots.count === 'number') {
		const form = new Intl.PluralRules(language).select(slots.count) === 'one' ? 'one' : 'other'
		const pluralKey = `${key}_${form}`
		text = table[pluralKey] ?? english[pluralKey] ?? text
	}
	return (text ?? key).replace(/\{\{(\w+)\}\}/g, (whole, name: string) =>
		name in slots ? String(slots[name]) : whole,
	)
}

/** The label for an object type ("bet" gives Bet or, in Danish, Bet; "loop" gives Flow). */
export function typeLabel(language: UiLanguage, objectType: string | null | undefined): string {
	if (!objectType) return t(language, 'type.card')
	const key = `type.${objectType}`
	const table = TEXTS[language] ?? TEXTS.en
	return table[key] ?? `${objectType.charAt(0).toUpperCase()}${objectType.slice(1)}`
}
