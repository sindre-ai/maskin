// Pure helpers for the Items Filter button and its editable pills. Kept free of
// React so the wording rules (one text for list, pill and pinned chip) are
// testable on their own.

import { typeLabel } from '@/lib/constants'
import i18n from '@/lib/i18n'
import { UPDATED_BUCKET_LABELS, type UpdatedBucket } from '@/lib/objects-updated-buckets'
import type { TFunction } from 'i18next'

export type FilterOperator = 'is' | 'is_any_of' | 'is_not'

const OPERATOR_DEFAULT: Record<FilterOperator, string> = {
	is: 'is',
	is_any_of: 'is any of',
	is_not: 'is not',
}

/** The operator word of a filter pill, in the interface language. */
export function operatorLabel(operator: FilterOperator): string {
	return i18n.t(`objects:list.operator.${operator}`, { defaultValue: OPERATOR_DEFAULT[operator] })
}

/** The updated bucket ("Today", "This week") in the interface language. */
export function updatedBucketLabel(bucket: UpdatedBucket): string {
	return i18n.t(`objects:list.updated.${bucket}`, { defaultValue: UPDATED_BUCKET_LABELS[bucket] })
}

/** A status as a filter value: its translated name, or the sentence-cased code for a status of
 *  the workspace's own. */
export function statusValueText(raw: string): string {
	return i18n.t([`shared:status.${raw}`, `objects:status.${raw}`], { defaultValue: valueText(raw) })
}

/** A status in lower case, as the chip and the filter summaries read it ("in progress"). English
 *  keeps the code with its underscores turned into spaces; another language uses its own word. */
export function statusPhrase(raw: string): string {
	const plain = raw.replace(/_/g, ' ')
	if (i18n.language === 'en') return plain
	return i18n
		.t([`shared:status.${raw}`, `objects:status.${raw}`], { defaultValue: plain })
		.toLowerCase()
}

/** A type's singular name ("Bet") in the interface language. A name the workspace chose itself is
 *  shown as written: only the product's own default name is translated. */
export function translateTypeName(type: string, label: string, language: string): string {
	if (language === 'en') return label
	for (const key of [`shared:objectType.${type}`, `objects:objectType.${type}`]) {
		if (i18n.exists(key, { lng: 'en' }) && i18n.t(key, { lng: 'en' }) === label) {
			return i18n.t(key, { lng: language })
		}
	}
	return label
}

/** A status for a picker row. English keeps the code as stored; another language shows its word. */
export function statusOptionLabel(raw: string, t: TFunction): string {
	if (i18n.language === 'en') return raw
	return t([`shared:status.${raw}`, `status.${raw}`], { defaultValue: valueText(raw) })
}

/** A raw type key as a filter label: English keeps the key (the list capitalises it), another
 *  language uses its word for the type. */
export function typeKeyLabel(type: string): string {
	return i18n.language === 'en' ? type : typeLabel(type)
}

/** The tab caption of a type ("Bets"). A caption the workspace renamed is shown as written. */
export function typeTabLabel(label: string, type: string | undefined, t: TFunction): string {
	if (!type) return label
	const key = `list.tab.${type}`
	if (!i18n.exists(`objects:${key}`, { lng: 'en' })) return label
	if (i18n.t(`objects:${key}`, { lng: 'en' }) !== label) return label
	return t(key)
}

/** The plural noun of a type for sentences ("bets"). A type the workspace renamed, or one
 *  without wording, falls back to the plain English plural. */
export function typePluralNoun(type: string, singularLower: string, t: TFunction): string {
	// English keeps the exact words the workspace names its types with.
	if (i18n.language === 'en') return pluralNoun(singularLower)
	const namesKey = `objects:list.nounOf.${type}`
	if (!i18n.exists(namesKey, { lng: 'en' })) return pluralNoun(singularLower)
	if (!i18n.t(namesKey, { lng: 'en' }).split('|').includes(singularLower)) {
		return pluralNoun(singularLower)
	}
	return t(`list.noun.${type}`, { defaultValue: pluralNoun(singularLower) })
}

/** "manufacturing_industrial" reads "Manufacturing industrial" everywhere. */
export function valueText(raw: string): string {
	const text = raw.replace(/_/g, ' ')
	return text.charAt(0).toUpperCase() + text.slice(1)
}

/** A field name in sentence case: "business_type" reads "Business type". */
export function fieldLabel(name: string): string {
	return valueText(name)
}

export function splitValues(list: string | undefined): string[] {
	return list ? list.split(',').filter(Boolean) : []
}

export function joinValues(values: string[]): string | undefined {
	return values.length > 0 ? values.join(',') : undefined
}

/** Toggle one value in a comma list; an emptied list returns undefined. */
export function toggleValue(list: string | undefined, value: string): string | undefined {
	const values = splitValues(list)
	return joinValues(values.includes(value) ? values.filter((v) => v !== value) : [...values, value])
}

/** "Manufacturing industrial" for one value, "Manufacturing industrial +1" for two. */
export function pillValueLabel(values: string[], label: (raw: string) => string = valueText) {
	const [first, ...rest] = values
	if (first === undefined) return ''
	return rest.length > 0 ? `${label(first)} +${rest.length}` : label(first)
}

export function operatorFor(valueCount: number, negate: boolean): FilterOperator {
	if (negate) return 'is_not'
	return valueCount > 1 ? 'is_any_of' : 'is'
}

/** Boolean fields hold the strings "true" and "false"; people read Yes and No. */
export function booleanValueLabel(raw: string): string {
	if (raw === 'true') return i18n.t('objects:list.value.yes', { defaultValue: 'Yes' })
	if (raw === 'false') return i18n.t('objects:list.value.no', { defaultValue: 'No' })
	return valueText(raw)
}

/** Casefolded, locale-aware A to Z, as every list in the app sorts. */
export function compareLabels(a: string, b: string): number {
	return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
}

/** "company" becomes "companies", "task" becomes "tasks". */
export function pluralNoun(singular: string): string {
	return /[^aeiou]y$/i.test(singular) ? `${singular.slice(0, -1)}ies` : `${singular}s`
}
