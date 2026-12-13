// Pure helpers for the Items Filter button and its editable pills. Kept free of
// React so the wording rules (one text for list, pill and pinned chip) are
// testable on their own.

export type FilterOperator = 'is' | 'is_any_of' | 'is_not'

export const OPERATOR_LABEL: Record<FilterOperator, string> = {
	is: 'is',
	is_any_of: 'is any of',
	is_not: 'is not',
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
	if (raw === 'true') return 'Yes'
	if (raw === 'false') return 'No'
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
