import {
	type BookingFacts,
	bookingCardLines,
	bookingRefusal,
	latestEarlierVoucher,
	parseBankLines,
	parseChart,
	parsePostedEntries,
	parsePurchaseVoucher,
	runBookingChecks,
	supplierKey,
} from './booking-checks'
import { type DineroOwnerCall, dineroOwnerSession } from './review'

/**
 * Before a BookVoucher card is raised: read what the checks need from Dinero and run them
 * (./booking-checks.ts). Read only. Nothing here writes to Dinero or books anything.
 *
 * - A failed check refuses the call in plain words and raises no card.
 * - A passed run gives the lines the card shows.
 * - A read that cannot be made never passes a check and never removes the card: the card still
 *   goes to a person, with a line that says the checks could not run and why.
 */

export type BookingPrep = { kind: 'refuse'; text: string } | { kind: 'card'; lines: string[] }

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
/** The chart and a day of bank lines are long answers: keep all of them. */
const BIG = 400_000
const DAY_MS = 86_400_000

const addDays = (date: string, days: number) =>
	new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)

const couldNotRun = (reason: string): BookingPrep => ({
	kind: 'card',
	lines: [
		`Checks could not run: ${reason} The card is raised without them, so look at the voucher in Dinero before approving.`,
	],
})

/** The numeric organization id, or null. Dinero's id is a number, never a guid. */
function organizationOf(args: Record<string, unknown>): number | null {
	const v = args.organizationId
	if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return v
	return typeof v === 'string' && /^[1-9][0-9]{0,15}$/.test(v.trim()) ? Number(v.trim()) : null
}

/**
 * The checks for one BookVoucher call. call is a session on Dinero's own server (review.ts), so
 * the tests give it the real answers instead of a network. The arguments are checked here before
 * they are used in any read.
 */
export async function prepareBookingCard(
	call: DineroOwnerCall,
	rawArgs: unknown,
	today: string = new Date().toISOString().slice(0, 10),
): Promise<BookingPrep> {
	const args =
		rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
			? (rawArgs as Record<string, unknown>)
			: {}
	const guid = typeof args.voucherGuid === 'string' ? args.voucherGuid.trim() : ''
	const org = organizationOf(args)
	if (!GUID.test(guid) || org === null) {
		return {
			kind: 'refuse',
			text: 'BookVoucher needs organizationId (the number from list_organizations) and voucherGuid (the guid of the voucher draft). Nothing was sent to Dinero.',
		}
	}
	const callTimestamp =
		typeof args.timestamp === 'string' && args.timestamp.trim() ? args.timestamp.trim() : null

	try {
		const read = await call('get_purchase_voucher', { organizationId: org, voucherGuid: guid })
		if (!read.ok || !read.text) {
			return couldNotRun(
				`Dinero did not show the voucher (${(read.text ?? 'no answer').slice(0, 160)}).`,
			)
		}
		const voucher = parsePurchaseVoucher(read.text)
		if (!voucher) return couldNotRun('Dinero did not show this as a purchase voucher.')

		const key = supplierKey(voucher)
		const from = addDays(voucher.date, -3)
		const to = addDays(voucher.date, 21) > today ? today : addDays(voucher.date, 21)
		const [chartRead, bankRead, entriesRead] = await Promise.all([
			call('get_chart_of_accounts', { organizationId: org }, BIG),
			key
				? call(
						'SearchBankTransactions',
						{
							organizationId: org,
							fromDate: from,
							toDate: to,
							searchTerm: key,
							includeReconciled: true,
						},
						BIG,
					)
				: Promise.resolve(null),
			key && ISO_DATE.test(voucher.date)
				? call(
						'list_vouchers',
						{ organizationId: org, fromDate: addDays(voucher.date, -180), toDate: today },
						BIG,
					)
				: Promise.resolve(null),
		])
		const chart = chartRead.ok && chartRead.text ? parseChart(chartRead.text) : null
		const bankLines = bankRead?.ok && bankRead.text ? parseBankLines(bankRead.text) : null
		const entries =
			entriesRead?.ok && entriesRead.text ? parsePostedEntries(entriesRead.text) : null
		const facts: BookingFacts = {
			callTimestamp,
			chart,
			bankLines,
			earlier:
				entries === null || chart === null ? null : latestEarlierVoucher(voucher, entries, chart),
		}
		const result = runBookingChecks(voucher, facts)
		if (!chart) {
			result.notes.push('Account names could not be read, so accounts show as numbers.')
		}
		if (result.failed.length > 0) return { kind: 'refuse', text: bookingRefusal(result) }
		return { kind: 'card', lines: bookingCardLines(result) }
	} catch {
		return couldNotRun('Dinero could not be reached.')
	}
}

/**
 * The same, for the gateway: signs in with the headers the gateway already holds for this
 * connection. A sign-in that fails is a check that could not run, not a stop: the card still goes
 * to a person.
 */
export async function prepareBookingForGateway(
	upstreamHeaders: () => Promise<Record<string, string>>,
	args: unknown,
): Promise<BookingPrep> {
	let token: string
	try {
		const headers = await upstreamHeaders()
		token = (headers.Authorization ?? headers.authorization ?? '').replace(/^Bearer\s+/i, '')
	} catch {
		return couldNotRun('the sign-in to Dinero was not available.')
	}
	if (!token) return couldNotRun('the sign-in to Dinero was not available.')
	return prepareBookingCard(dineroOwnerSession(token), args)
}
