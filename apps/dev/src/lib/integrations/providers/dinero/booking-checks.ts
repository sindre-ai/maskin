import { z } from 'zod'

/**
 * The checks Maskin runs on a purchase voucher before a card asks a person to book it
 * (BookVoucher). Pure: no database and no network, so it is tested with real vouchers. The gateway
 * reads the voucher, the supplier's earlier entries, the company bank lines and the chart of
 * accounts from Dinero (./booking-read.ts) and hands the answers to runBookingChecks.
 *
 * The case that made them (22 Dec 2026, voucher 179, Anthropic 8 Jul): the voucher text said the
 * owner paid on a private card, the voucher was a credit purchase, so Dinero posted it as an unpaid
 * payable on 63000 Kreditorer. It belonged on 63100 Udlæg ansatte og ejer. The card showed only the
 * voucher id and version stamp, so the tap was blind. A failed check stops the card and tells the
 * agent what to fix. A passed check is listed on the card in plain words. A check that cannot run is
 * never a pass: it is said on the card, and the card still goes to a person.
 */

const num = z.number().finite()

/** One line of get_purchase_voucher, as Dinero's own server answers it. */
const voucherLineSchema = z.object({
	description: z.string().nullish(),
	vatCode: z.string().nullish(),
	accountNumber: num.nullish(),
	amountExclVat: num.nullish(),
	amountInclVat: num.nullish(),
	vatAmount: num.nullish(),
})

const voucherSchema = z.object({
	voucherGuid: z.string(),
	timestamp: z.string().nullish(),
	status: z.string().nullish(),
	fileGuid: z.string().nullish(),
	voucherNumber: num.nullish(),
	voucherDate: z.string(),
	purchaseType: z.string().nullish(),
	depositAccountNumber: num.nullish(),
	currencyKey: z.string().nullish(),
	lines: z.array(voucherLineSchema),
})

const chartSchema = z.array(
	z.object({
		accountNumber: num,
		name: z.string(),
		category: z.string().nullish(),
	}),
)

const bankSchema = z.object({
	bankTransactions: z.array(
		z.object({
			date: z.string(),
			amount: num,
			currency: z.string().nullish(),
			originalText: z.string().nullish(),
			isReconciled: z.boolean().nullish(),
			details: z
				.object({ originalAmount: num.nullish(), originalCurrency: z.string().nullish() })
				.nullish(),
			supplierMatches: z.array(z.object({ name: z.string().nullish() })).nullish(),
		}),
	),
})

const entriesSchema = z.array(
	z.object({
		voucherNumber: num,
		accountNumber: num,
		date: z.string(),
		text: z.string().nullish(),
		type: z.string().nullish(),
	}),
)

export interface VoucherLineFacts {
	description: string
	vatCode: string | null
	accountNumber: number | null
	amountExclVat: number
	amountInclVat: number
}

export interface PurchaseVoucherFacts {
	guid: string
	timestamp: string | null
	status: string | null
	number: number | null
	date: string
	/** cash: paid at once from the deposit account. credit: an unpaid payable on creditors. */
	purchaseType: string | null
	depositAccountNumber: number | null
	currency: string
	fileGuid: string | null
	lines: VoucherLineFacts[]
	totalExclVat: number
	totalInclVat: number
}

export interface BankLineFacts {
	/** YYYY-MM-DD */
	date: string
	/** In the company currency, negative when money left the account. */
	amount: number
	currency: string
	/** What a foreign card payment was in the shop's currency. */
	originalAmount: number | null
	originalCurrency: string | null
	text: string
	reconciled: boolean
}

export interface AccountFacts {
	number: number
	name: string
	category: string | null
}

/** The expense accounts of the latest earlier booked voucher whose text names the same supplier. */
export interface EarlierVoucherFacts {
	number: number
	date: string
	accounts: number[]
}

/** What the reads found. null means that read could not be made: the check says so, it never passes. */
export interface BookingFacts {
	/** The version stamp the agent sent with BookVoucher. */
	callTimestamp: string | null
	chart: AccountFacts[] | null
	bankLines: BankLineFacts[] | null
	earlier: EarlierVoucherFacts | 'none' | null
}

export interface BookingCheckResult {
	/** Plain-words lines for what was checked and held. */
	passed: string[]
	/** A failed check: what is wrong and how to fix it. Any one stops the card. */
	failed: string[]
	/** What could not be checked, or is worth a person's eye, without being wrong. */
	notes: string[]
	/** The voucher's own content, as text lines for the card. */
	voucherLines: string[]
}

const parseJson = (text: string): unknown => {
	try {
		return JSON.parse(text)
	} catch {
		return null
	}
}

/** The voucher from get_purchase_voucher's answer, or null when the answer is not a purchase voucher. */
export function parsePurchaseVoucher(text: string): PurchaseVoucherFacts | null {
	const parsed = voucherSchema.safeParse(parseJson(text))
	if (!parsed.success) return null
	const v = parsed.data
	const lines = v.lines.map((l) => ({
		description: (l.description ?? '').trim(),
		vatCode: l.vatCode ?? null,
		accountNumber: l.accountNumber ?? null,
		amountExclVat: l.amountExclVat ?? l.amountInclVat ?? 0,
		amountInclVat: l.amountInclVat ?? l.amountExclVat ?? 0,
	}))
	return {
		guid: v.voucherGuid,
		timestamp: v.timestamp?.trim() || null,
		status: v.status ?? null,
		number: v.voucherNumber ?? null,
		date: v.voucherDate.slice(0, 10),
		purchaseType: v.purchaseType?.toLowerCase() ?? null,
		depositAccountNumber: v.depositAccountNumber ?? null,
		currency: v.currencyKey ?? 'DKK',
		fileGuid: v.fileGuid?.trim() || null,
		lines,
		totalExclVat: round2(lines.reduce((s, l) => s + l.amountExclVat, 0)),
		totalInclVat: round2(lines.reduce((s, l) => s + l.amountInclVat, 0)),
	}
}

export function parseChart(text: string): AccountFacts[] | null {
	const parsed = chartSchema.safeParse(parseJson(text))
	if (!parsed.success) return null
	return parsed.data.map((a) => ({
		number: a.accountNumber,
		name: a.name,
		category: a.category ?? null,
	}))
}

export function parseBankLines(text: string): BankLineFacts[] | null {
	const parsed = bankSchema.safeParse(parseJson(text))
	if (!parsed.success) return null
	return parsed.data.bankTransactions.map((t) => ({
		date: t.date.slice(0, 10),
		amount: t.amount,
		currency: t.currency ?? 'DKK',
		originalAmount: t.details?.originalAmount ?? null,
		originalCurrency: t.details?.originalCurrency ?? null,
		text: [t.originalText ?? '', ...(t.supplierMatches ?? []).map((s) => s.name ?? '')]
			.join(' ')
			.trim(),
		reconciled: t.isReconciled === true,
	}))
}

/** The posted entries Dinero lists (list_vouchers), as the rows of the parser's schema. */
export type PostedEntry = z.infer<typeof entriesSchema>[number]

export function parsePostedEntries(text: string): PostedEntry[] | null {
	const parsed = entriesSchema.safeParse(parseJson(text))
	return parsed.success ? parsed.data : null
}

const round2 = (n: number) => Math.round(n * 100) / 100
const money = (n: number) => n.toFixed(2)
const sameAmount = (a: number, b: number) => Math.abs(a - b) < 0.015

/**
 * How the voucher text says the owner paid out of their own pocket: Danish and English, matching
 * the words the bookkeeping flow writes ("Betalt privat af ejer med Bank Norwegian-kort, udlæg").
 */
const OWNER_PAID =
	/betalt\s+privat|privat\s+betalt|betalt\s+af\s+ejer|udl[æa]g|paid\s+(privately|personally|by\s+the\s+owner)|out[\s-]of[\s-]pocket|owner\s+paid/i

export function ownerPaidInText(v: PurchaseVoucherFacts): boolean {
	return v.lines.some((l) => OWNER_PAID.test(l.description))
}

/** The supplier as the voucher names it: the first words of the first line, up to the first comma. */
export function supplierLabel(v: PurchaseVoucherFacts): string {
	const first = v.lines.find((l) => l.description)?.description ?? ''
	return first.split(/[,;(]/)[0]?.trim().slice(0, 60) ?? ''
}

/** The word a bank text and an earlier voucher are matched on: the first word of the label. */
export function supplierKey(v: PurchaseVoucherFacts): string {
	const word =
		supplierLabel(v)
			.split(/\s+/)[0]
			?.replace(/[^\p{L}\p{N}]/gu, '') ?? ''
	return word.length >= 3 ? word.toLowerCase() : ''
}

/** Account categories that are not an expense: money, debt and VAT. */
const NOT_EXPENSE = new Set(['Liquid Assets', 'Short Term Debt', 'Vat Due', 'Long Term Debt'])

/** The bank lines that could be the payment of this voucher: same amount, same supplier, close in date. */
export function matchBankLines(v: PurchaseVoucherFacts, lines: BankLineFacts[]): BankLineFacts[] {
	const key = supplierKey(v)
	if (!key) return []
	const from = Date.parse(`${v.date}T00:00:00Z`) - 3 * 86_400_000
	const to = Date.parse(`${v.date}T00:00:00Z`) + 21 * 86_400_000
	return lines.filter((l) => {
		const at = Date.parse(`${l.date}T00:00:00Z`)
		if (!(at >= from && at <= to) || l.amount >= 0) return false
		if (!l.text.toLowerCase().includes(key)) return false
		const spent = Math.abs(l.amount)
		if (v.currency === l.currency) return sameAmount(spent, v.totalInclVat)
		return (
			l.originalCurrency === v.currency &&
			l.originalAmount !== null &&
			sameAmount(l.originalAmount, v.totalInclVat)
		)
	})
}

const nameOf = (chart: AccountFacts[] | null, n: number | null): string => {
	if (n === null) return 'no account'
	const a = chart?.find((x) => x.number === n)
	return a ? `${n} ${a.name}` : `${n}`
}

function paidHow(
	v: PurchaseVoucherFacts,
	facts: BookingFacts,
	out: Pick<BookingCheckResult, 'passed' | 'failed' | 'notes'>,
): void {
	const chart = facts.chart
	const outlay = chart?.find((a) => /udl[æa]g/i.test(a.name) && a.category === 'Short Term Debt')
	const isBank = (n: number | null) =>
		n !== null && chart?.find((a) => a.number === n)?.category === 'Liquid Assets'
	const credit = v.purchaseType === 'credit'
	const ownerPaid = ownerPaidInText(v)
	const settles = credit
		? 'creditors, as an unpaid supplier invoice'
		: `${nameOf(chart, v.depositAccountNumber)} (cash purchase)`

	if (facts.bankLines === null) {
		out.notes.push(
			`Paid how could not be checked: the company bank lines could not be read. The voucher settles on ${settles}.`,
		)
		return
	}
	const open = matchBankLines(v, facts.bankLines).filter((l) => !l.reconciled)
	const taken = matchBankLines(v, facts.bankLines).filter((l) => l.reconciled)
	if (taken.length > 0 && open.length === 0) {
		out.notes.push(
			'A matching bank line is already matched to another entry in Dinero. Check this is not a second booking of the same payment.',
		)
	}
	const bank = open[0]
	if (bank) {
		const line = `${bank.date}, ${money(Math.abs(bank.amount))} ${bank.currency}, ${bank.text.split(' ').slice(0, 4).join(' ')}`
		if (!credit && (chart ? isBank(v.depositAccountNumber) : v.depositAccountNumber !== null)) {
			out.passed.push(
				`Paid how: the company bank line (${line}) matches the amount and supplier, and the voucher settles on ${settles}.`,
			)
		} else {
			out.failed.push(
				`Paid how: the company bank paid this (${line}), so the voucher must settle on the bank account. It settles on ${settles} instead, which would leave a payment in the bank and an unpaid payable in the books. Change it to a cash purchase with the bank account as the deposit account (update_purchase_voucher_draft), then call BookVoucher again with the new timestamp.`,
			)
		}
		return
	}
	if (ownerPaid) {
		if (!credit && outlay && v.depositAccountNumber === outlay.number) {
			out.passed.push(
				`Paid how: the text says the owner paid privately, no company bank line matches, and the voucher settles on ${nameOf(chart, outlay.number)}.`,
			)
		} else {
			const target = outlay ? nameOf(chart, outlay.number) : 'the owner outlay account'
			out.failed.push(
				`Paid how: the text says the owner paid privately and no company bank line matches, but the voucher settles on ${settles}. That books it as an unpaid payable to the supplier, which it is not. Change it so it settles on ${target} (update_purchase_voucher_draft, cash purchase with that deposit account). If Dinero refuses that account, do not book: say so in your reply so a person can decide. Then call BookVoucher again with the new timestamp.`,
			)
		}
		return
	}
	// No bank payment and no statement that the owner paid: say what it is, never call it checked.
	out.notes.push(
		credit
			? 'Paid how: booked as an unpaid supplier invoice. No company bank line matches and the text does not say the owner paid.'
			: `Paid how: no company bank line matches yet, so the payment from ${nameOf(chart, v.depositAccountNumber)} is not confirmed by the bank.`,
	)
}

/**
 * All checks for one purchase voucher. Failures are things the agent can fix; notes are things a
 * person should see. Nothing here reads anything: a read that could not be made arrives as null.
 */
export function runBookingChecks(v: PurchaseVoucherFacts, facts: BookingFacts): BookingCheckResult {
	const passed: string[] = []
	const failed: string[] = []
	const notes: string[] = []
	const out = { passed, failed, notes }

	if (v.status && v.status !== 'Draft') {
		notes.push(
			`Dinero shows this voucher as ${v.status}, not as a draft. Dinero will refuse to book it again.`,
		)
	}

	// The version the agent looked at is the version that is booked.
	if (facts.callTimestamp !== null && v.timestamp !== null) {
		if (facts.callTimestamp === v.timestamp) {
			passed.push('Version: the voucher is unchanged since the agent read it.')
		} else {
			failed.push(
				'Version: the voucher changed in Dinero after the agent read it. Read it again with get_purchase_voucher, then call BookVoucher with the new timestamp.',
			)
		}
	}

	if (v.fileGuid) passed.push('Receipt: a file is attached to the voucher.')
	else {
		failed.push(
			'Receipt: no file is attached to the voucher. Upload the receipt (upload_file), add its file id to the draft (update_purchase_voucher_draft), then call BookVoucher again with the new timestamp. If there is no receipt, do not book: say so in your reply.',
		)
	}

	paidHow(v, facts, out)

	// Same account as the supplier's last booked voucher. A mismatch is a note: the text match that
	// finds the supplier is not exact enough to stop an agent on, and a person may have a reason.
	const accounts = [...new Set(v.lines.map((l) => l.accountNumber).filter((n) => n !== null))]
	if (facts.earlier === null) {
		notes.push(
			"Same as before could not be checked: the supplier's earlier entries could not be read.",
		)
	} else if (facts.earlier === 'none') {
		notes.push(
			"First voucher for this supplier that Dinero's entries show, so there is nothing to compare the account with.",
		)
	} else {
		const e = facts.earlier
		const same =
			accounts.length === e.accounts.length &&
			accounts.every((a) => e.accounts.includes(a as number))
		if (same) {
			passed.push(
				`Same as before: account ${accounts.join(', ')} is what voucher ${e.number} (${e.date}) used for this supplier. VAT codes are not compared.`,
			)
		} else {
			notes.push(
				`Differs from before: this voucher uses account ${accounts.join(', ') || 'none'}, the supplier's last voucher ${e.number} (${e.date}) used ${e.accounts.join(', ') || 'none'}.`,
			)
		}
	}

	return { passed, failed, notes, voucherLines: voucherCardLines(v, facts.chart) }
}

/** The voucher itself as card lines, so a person sees what is being booked and not only its id. */
export function voucherCardLines(v: PurchaseVoucherFacts, chart: AccountFacts[] | null): string[] {
	const out = [
		`Voucher: ${supplierLabel(v) || 'no text'}${v.number ? `, number ${v.number}` : ''}`,
		`Date: ${v.date}`,
		`Amount: ${money(v.totalInclVat)} ${v.currency} including VAT, ${money(v.totalExclVat)} ${v.currency} excluding VAT`,
	]
	for (const l of v.lines) {
		out.push(
			`Line: ${nameOf(chart, l.accountNumber)}, VAT code ${l.vatCode ?? 'none'}, ${money(l.amountInclVat)} ${v.currency}`,
		)
	}
	out.push(
		v.purchaseType === 'credit'
			? 'Settles on: creditors, as an unpaid supplier invoice (credit purchase)'
			: `Settles on: ${nameOf(chart, v.depositAccountNumber)} (cash purchase)`,
	)
	return out
}

/** The earlier voucher to compare with, from the supplier's posted entries. */
export function latestEarlierVoucher(
	v: PurchaseVoucherFacts,
	entries: PostedEntry[],
	chart: AccountFacts[] | null,
): EarlierVoucherFacts | 'none' {
	const key = supplierKey(v)
	if (!key) return 'none'
	const byNumber = new Map<number, { date: string; accounts: Set<number> }>()
	for (const e of entries) {
		if (e.voucherNumber === v.number) continue
		if (!(e.text ?? '').toLowerCase().startsWith(key)) continue
		const cat = chart?.find((a) => a.number === e.accountNumber)?.category ?? null
		if (!chart || cat === null || NOT_EXPENSE.has(cat)) continue
		const row = byNumber.get(e.voucherNumber) ?? { date: e.date.slice(0, 10), accounts: new Set() }
		row.accounts.add(e.accountNumber)
		byNumber.set(e.voucherNumber, row)
	}
	const latest = [...byNumber.entries()].sort((a, b) => b[1].date.localeCompare(a[1].date))[0]
	return latest
		? { number: latest[0], date: latest[1].date, accounts: [...latest[1].accounts].sort() }
		: 'none'
}

/** The card text: the voucher, what was checked, and what a person should look at. */
export function bookingCardLines(result: BookingCheckResult): string[] {
	return [
		...result.voucherLines,
		...result.passed.map((p) => `Checked: ${p}`),
		...result.notes.map((n) => `Note: ${n}`),
	]
}

/** The refusal the agent gets when a check fails, in the same words style as dineroCallRefusal. */
export function bookingRefusal(result: BookingCheckResult): string {
	return `BookVoucher was stopped by ${result.failed.length === 1 ? 'a check' : `${result.failed.length} checks`} before a person was asked. Fix ${result.failed.length === 1 ? 'it' : 'them'} first: ${result.failed.join(' ')} Nothing was sent to Dinero.`
}
