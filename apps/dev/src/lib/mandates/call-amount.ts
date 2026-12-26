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
