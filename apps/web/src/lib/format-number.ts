import { uiLocale } from '@/lib/ui-language'
// One decimal at most, grouped the way the reader's own locale groups (992,880 / 992.880),
// the same rule the iPhone app uses for a figure.
const FORMAT = new Intl.NumberFormat(uiLocale(), { maximumFractionDigits: 1 })

export function formatFigure(value: number): string {
	return Number.isFinite(value) ? FORMAT.format(value) : String(value)
}

/**
 * An amount of money in the reader's own format: 1.234,50 kr. in Danish, $1,234.50 in English.
 * Which currency is shown is decided by the caller; this only writes it.
 */
export function formatMoney(
	value: number,
	currency: string,
	options: Intl.NumberFormatOptions = {},
): string {
	return new Intl.NumberFormat(uiLocale('en-US'), {
		style: 'currency',
		currency,
		...options,
	}).format(value)
}
