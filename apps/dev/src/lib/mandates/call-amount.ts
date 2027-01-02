/**
 * The amount one tool call moves, read from the call's own arguments, so a row's amount limit has
 * something to compare with. The tool servers do not declare an amount, so this reads the one
 * argument a person would call the amount: a top-level number (or a plain numeric string) under
 * one of the names below, else the same names one object down (an invoice, a payment). A call with
 * no such argument has no amount, and the limit then does not trip on it: the floors already ask
 * for a finance write or a price. The amount is whatever the call says, in the call's own
 * currency, and is never read from the agent's words.
 */
const AMOUNT_KEYS = ['amount', 'total', 'total_amount', 'amount_total', 'sum', 'price'] as const

function numberOf(value: unknown): number | null {
	if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null
	if (typeof value === 'string' && /^\d+([.,]\d+)?$/.test(value.trim())) {
		return Number(value.trim().replace(',', '.'))
	}
	return null
}

function fromObject(o: Record<string, unknown>): number | null {
	for (const [key, value] of Object.entries(o)) {
		if (!(AMOUNT_KEYS as readonly string[]).includes(key.toLowerCase())) continue
		const n = numberOf(value)
		if (n !== null) return n
	}
	return null
}

export function amountOfArgs(args: unknown): number | null {
	if (!args || typeof args !== 'object' || Array.isArray(args)) return null
	const top = args as Record<string, unknown>
	const direct = fromObject(top)
	if (direct !== null) return direct
	for (const value of Object.values(top)) {
		if (value && typeof value === 'object' && !Array.isArray(value)) {
			const nested = fromObject(value as Record<string, unknown>)
			if (nested !== null) return nested
		}
	}
	return null
}

const CURRENCY_KEYS = ['currency', 'currency_code', 'currencycode'] as const

/**
 * Kroner per one unit of a currency, rounded up so a cap trips a little early, never late. Fixed,
 * like DKK_PER_USD: there is no live rate in the gate. ASSUMED, a person confirms the table.
 */
const KR_PER_UNIT: Readonly<Record<string, number>> = {
	DKK: 1,
	EUR: 7.5,
	USD: 7,
	GBP: 9,
	SEK: 0.7,
	NOK: 0.7,
	CHF: 8,
}

/** A currency this table does not know is counted at this rate, high on purpose (ASSUMED). */
const UNKNOWN_CURRENCY_KR_PER_UNIT = 10

function currencyFrom(o: Record<string, unknown>): string | null | undefined {
	for (const [key, value] of Object.entries(o)) {
		if (!(CURRENCY_KEYS as readonly string[]).includes(key.toLowerCase())) continue
		if (typeof value === 'string' && /^[A-Za-z]{3}$/.test(value.trim())) {
			return value.trim().toUpperCase()
		}
		// A currency that is there but not a three-letter code is unknown, never read as kr.
		return null
	}
	return undefined
}

/**
 * The currency a call names, read beside its amount, else at the top of the call. Undefined when it
 * names none.
 */
export function currencyOfArgs(args: unknown): string | null | undefined {
	if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
	const top = args as Record<string, unknown>
	if (fromObject(top) !== null) return currencyFrom(top)
	for (const value of Object.values(top)) {
		if (value && typeof value === 'object' && !Array.isArray(value)) {
			const nested = value as Record<string, unknown>
			if (fromObject(nested) === null) continue
			// The currency sits beside the amount; a call that names it only at the top still counts.
			const own = currencyFrom(nested)
			return own === undefined ? currencyFrom(top) : own
		}
	}
	return undefined
}

/**
 * The amount one call moves, in whole kr rounded up, for the daily spend cap. A call that names
 * no currency is counted as kr, as before. A call in another currency is converted at the fixed
 * rate above, and a currency the table does not know is counted at a high rate, so a call in a
 * currency we cannot read can never slip under the cap as if it were kr.
 */
export function amountInKrOfArgs(args: unknown): number | null {
	const amount = amountOfArgs(args)
	if (amount === null) return null
	const currency = currencyOfArgs(args)
	if (currency === undefined) return amount
	const rate =
		currency === null
			? UNKNOWN_CURRENCY_KR_PER_UNIT
			: (KR_PER_UNIT[currency] ?? UNKNOWN_CURRENCY_KR_PER_UNIT)
	return Math.ceil(amount * rate)
}
