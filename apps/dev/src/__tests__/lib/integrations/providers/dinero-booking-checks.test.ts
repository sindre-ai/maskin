import { describe, expect, it } from 'vitest'
import {
	type BookingFacts,
	bookingCardLines,
	bookingRefusal,
	latestEarlierVoucher,
	matchBankLines,
	parseBankLines,
	parseChart,
	parsePostedEntries,
	parsePurchaseVoucher,
	runBookingChecks,
} from '../../../../lib/integrations/providers/dinero/booking-checks'
import {
	BANK_ANTHROPIC_DEC,
	BANK_NONE,
	CHART,
	ENTRIES_VOUCHER_179,
	VOUCHER_179_DRAFT,
	VOUCHER_ANTHROPIC_DEC_CASH,
} from './dinero-booking-fixtures'

const voucher = (text: string) => {
	const v = parsePurchaseVoucher(text)
	if (!v) throw new Error('fixture did not parse')
	return v
}
const chart = parseChart(CHART)

const facts = (over: Partial<BookingFacts> = {}): BookingFacts => ({
	callTimestamp: null,
	chart,
	bankLines: parseBankLines(BANK_NONE),
	earlier: 'none',
	...over,
})

describe('booking checks: voucher 179, the booking that went through wrong', () => {
	const v179 = voucher(VOUCHER_179_DRAFT)

	it('fails the paid-how check: the text says the owner paid, but it is an unpaid payable', () => {
		const out = runBookingChecks(v179, facts())
		expect(out.failed).toHaveLength(1)
		const failure = out.failed[0] ?? ''
		expect(failure).toContain('Paid how')
		expect(failure).toContain('owner paid privately')
		expect(failure).toContain('creditors')
		// It says where the voucher belongs, in the account's own words.
		expect(failure).toContain('63100 Udlæg ansatte og ejer')
		expect(out.passed.some((p) => p.startsWith('Paid how'))).toBe(false)
	})

	it('refuses the call in plain words, with the fix and the assurance nothing was sent', () => {
		const refusal = bookingRefusal(runBookingChecks(v179, facts()))
		expect(refusal).toContain('before a person was asked')
		expect(refusal).toContain('63100 Udlæg ansatte og ejer')
		expect(refusal).toContain('Nothing was sent to Dinero.')
	})

	it('passes once the draft settles on the owner outlay account', () => {
		const fixed = { ...v179, purchaseType: 'cash', depositAccountNumber: 63100 }
		const out = runBookingChecks(fixed, facts())
		expect(out.failed).toEqual([])
		expect(out.passed.join('\n')).toContain('63100 Udlæg ansatte og ejer')
	})

	it('cannot be passed by leaving the bank read out: it is a note, never a pass', () => {
		const out = runBookingChecks(v179, facts({ bankLines: null }))
		expect(out.failed).toEqual([])
		expect(out.passed.some((p) => p.startsWith('Paid how'))).toBe(false)
		expect(out.notes.join('\n')).toContain('Paid how could not be checked')
	})
})

describe('booking checks: a correct draft (Anthropic 21 Dec, cash on the bank account)', () => {
	const v = voucher(VOUCHER_ANTHROPIC_DEC_CASH)
	const earlier = latestEarlierVoucher(v, parsePostedEntries(ENTRIES_VOUCHER_179) ?? [], chart)

	it('passes and lists what it checked', () => {
		const out = runBookingChecks(
			v,
			facts({
				callTimestamp: '0000000032FC7E17',
				bankLines: parseBankLines(BANK_ANTHROPIC_DEC),
				earlier,
			}),
		)
		expect(out.failed).toEqual([])
		expect(out.passed.map((p) => p.split(':')[0])).toEqual([
			'Version',
			'Receipt',
			'Paid how',
			'Same as before',
		])
		const lines = bookingCardLines(out)
		expect(lines).toContain('Date: 2026-12-21')
		expect(lines).toContain('Amount: 538.35 DKK including VAT, 538.35 DKK excluding VAT')
		expect(lines.some((l) => l.startsWith('Settles on: 55000 Danske Bank Erhvervskonti'))).toBe(
			true,
		)
		expect(lines.some((l) => l.startsWith('Checked: Paid how') && l.includes('2026-12-23'))).toBe(
			true,
		)
		expect(
			lines.some((l) => l.startsWith('Checked: Same as before') && l.includes('voucher 179')),
		).toBe(true)
	})

	it('the earlier voucher is found from real posted entries, expense accounts only', () => {
		expect(earlier).toEqual({ number: 179, date: '2026-07-08', accounts: [7320] })
	})

	it('a changed account is a note a person sees, not a stop', () => {
		const other = { ...v, lines: v.lines.map((l) => ({ ...l, accountNumber: 2200 })) }
		const out = runBookingChecks(
			other,
			facts({ bankLines: parseBankLines(BANK_ANTHROPIC_DEC), earlier }),
		)
		expect(out.failed).toEqual([])
		expect(out.notes.join('\n')).toContain('Differs from before')
	})

	it('says it is the first voucher when nothing earlier is found', () => {
		const out = runBookingChecks(v, facts({ bankLines: parseBankLines(BANK_ANTHROPIC_DEC) }))
		expect(out.notes.join('\n')).toContain('First voucher for this supplier')
	})
})

describe('booking checks: the other rules', () => {
	const v = voucher(VOUCHER_ANTHROPIC_DEC_CASH)

	it('stops a voucher with no receipt', () => {
		const out = runBookingChecks({ ...v, fileGuid: null }, facts())
		expect(out.failed.join('\n')).toContain('Receipt: no file is attached')
	})

	it('stops a booking of a version the agent did not read', () => {
		const out = runBookingChecks(v, facts({ callTimestamp: '0000000000000001' }))
		expect(out.failed.join('\n')).toContain('Version: the voucher changed')
	})

	it('stops a credit purchase when the company bank already paid it', () => {
		const out = runBookingChecks(
			{ ...v, purchaseType: 'credit', depositAccountNumber: null },
			facts({ bankLines: parseBankLines(BANK_ANTHROPIC_DEC) }),
		)
		expect(out.failed.join('\n')).toContain('the company bank paid this')
	})

	it('does not count a bank line of another amount or supplier as the payment', () => {
		const lines = parseBankLines(BANK_ANTHROPIC_DEC) ?? []
		expect(matchBankLines(v, lines)).toHaveLength(1)
		expect(matchBankLines({ ...v, totalInclVat: 99 }, lines)).toHaveLength(0)
		const lines2 = lines.map((l) => ({ ...l, text: 'GOOGLE WORKSPACE' }))
		expect(matchBankLines(v, lines2)).toHaveLength(0)
	})

	it('matches a foreign card payment on the amount in the shop currency', () => {
		const eur = { ...v, currency: 'EUR', totalInclVat: 72.01 }
		expect(matchBankLines(eur, parseBankLines(BANK_ANTHROPIC_DEC) ?? [])).toHaveLength(1)
	})

	it('says so when no bank line matches and the text does not say the owner paid', () => {
		const credit = { ...v, purchaseType: 'credit', depositAccountNumber: null }
		const out = runBookingChecks(credit, facts())
		expect(out.failed).toEqual([])
		expect(out.notes.join('\n')).toContain('unpaid supplier invoice')
	})
})

describe('reading what Dinero answered', () => {
	it('does not take an error or another kind of voucher for a purchase voucher', () => {
		expect(parsePurchaseVoucher('Voucher not found')).toBeNull()
		expect(parsePurchaseVoucher('{"voucherGuid":"x"}')).toBeNull()
		expect(parseChart('nope')).toBeNull()
		expect(parseBankLines('{"bankTransactions":"x"}')).toBeNull()
		expect(parsePostedEntries('{}')).toBeNull()
	})
})
