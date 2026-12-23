/**
 * Whether a text carries a price. A guardrail, not proof: it errs towards "price", because a miss
 * sends a quote without a person reading it, and a false hit costs one card. Unknown counts as
 * price: a text the gate cannot read is not let through.
 *
 * What counts (Danish and English): an amount with a currency, a word for price, offer, discount,
 * fee, quote or invoice, or an offer or invoice object linked to the draft.
 */
export type PriceVerdict = 'price' | 'none' | 'unknown'

const CURRENCY_CODES =
	'DKK|EUR|USD|GBP|SEK|NOK|CHF|kr|kroner|krone|euro|euros|dollar|dollars|pund|pounds'

// "1.500 kr", "kr. 1500", "DKK 5.000,-", "20 EUR", "$99", "€ 20", "£5", "5000,-", "99 kr."
const AMOUNT_THEN_CURRENCY = new RegExp(
	`\\d[\\d.,\\s\\u00a0]*\\s*(?:${CURRENCY_CODES})(?![A-Za-z])`,
	'i',
)
const CURRENCY_THEN_AMOUNT = new RegExp(`(?:^|[^A-Za-z])(?:${CURRENCY_CODES})\\.?\\s*\\d`, 'i')
const SYMBOL_AMOUNT = /[$€£]\s*\d|\d\s*[$€£]/
const DASH_AMOUNT = /\d[\d.]*,-/

const PRICE_WORDS = new RegExp(
	[
		// Danish
		'pris(?:en|er|erne)?',
		'timepris',
		'tilbud(?:det|dene)?',
		'rabat(?:ter|ten)?',
		'faktura(?:er|en|erne)?',
		'koster',
		'honorar(?:er|et)?',
		'betaling(?:en)?',
		'abonnement(?:et)?',
		'gebyr(?:er|et)?',
		// English
		'prices?',
		'pricing',
		'priced',
		'quote[sd]?',
		'quotation',
		'offers?',
		'discounts?',
		'invoices?',
		'fees?',
		'costs?',
		'payment',
		'subscription',
		'per (?:month|seat|user|year|hour)',
	]
		.map((w) => `\\b${w}\\b`)
		.join('|'),
	'i',
)

export function detectPrice(
	text: string | null | undefined,
	options: { offerOrInvoiceLinked?: boolean } = {},
): PriceVerdict {
	if (options.offerOrInvoiceLinked) return 'price'
	if (typeof text !== 'string' || text.trim().length === 0) return 'unknown'
	if (
		AMOUNT_THEN_CURRENCY.test(text) ||
		CURRENCY_THEN_AMOUNT.test(text) ||
		SYMBOL_AMOUNT.test(text) ||
		DASH_AMOUNT.test(text) ||
		PRICE_WORDS.test(text)
	) {
		return 'price'
	}
	return 'none'
}
