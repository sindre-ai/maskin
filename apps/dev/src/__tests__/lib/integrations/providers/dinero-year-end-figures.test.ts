import { describe, expect, it } from 'vitest'
import type { ReviewItem } from '../../../../lib/integrations/providers/dinero/review'
import { buildVatReport } from '../../../../lib/integrations/providers/dinero/vat-report'
import {
	YEAR_END_FIGURES_NOTICE,
	buildYearEndFigures,
} from '../../../../lib/integrations/providers/dinero/year-end-figures'

// An invented year with a handful of booked lines. The expected figures below are summed by hand
// from these rows, not by the code under test.
//   purchases, code I25: 1250.00 (VAT 250.00, net 1000.00) and 625.00 (VAT 125.00, net 500.00)
//   sales, code U25:     2500.00 (VAT 500.00, net 2000.00)
//   no VAT, code UDEN:   385.00
//   a code the report does not calculate, X99: 100.00
//   left out: a booked line that was reversed (999.00) and a draft that was never booked (400.00)
const item = (
	event_id: number,
	date: string,
	vat_code: string,
	amount: number,
	over: Partial<ReviewItem> = {},
): ReviewItem => ({
	event_id,
	at: null,
	tool: 'BookVoucher',
	outcome: 'success',
	booked: true,
	voucher_date: date,
	lines: [
		{ description: `Bilag ${event_id}`, amount, account: 2000, counter_account: null, vat_code },
	],
	receipt: null,
	result: null,
	reverses_event_id: null,
	reversed_by_event_id: null,
	can_reverse: false,
	cannot_reverse_because: null,
	...over,
})

const ITEMS: ReviewItem[] = [
	item(1, '2026-02-03', 'I25', 1250),
	item(2, '2026-05-12', 'I25', 625),
	item(3, '2026-06-30', 'U25', 2500),
	item(4, '2026-08-01', 'UDEN', 385),
	item(5, '2026-09-09', 'X99', 100),
	item(6, '2026-10-10', 'I25', 999, { reversed_by_event_id: 7 }),
	item(7, '2026-10-11', 'I25', -999, { reverses_event_id: 6 }),
	item(8, '2026-11-11', 'I25', 400, { booked: false, tool: 'CreatePurchaseVoucher' }),
]

const report = buildVatReport({
	from: '2026-01-01',
	to: '2026-12-31',
	items: ITEMS,
	figuresHash: 'a'.repeat(64),
})
const figures = buildYearEndFigures(report)

describe('year-end figures', () => {
	it('match the answer key summed by hand', () => {
		expect(figures.purchases).toEqual({
			lines: 2,
			amount_incl_vat: 1875,
			vat_amount: 375,
			net_amount: 1500,
		})
		expect(figures.sales).toEqual({
			lines: 1,
			amount_incl_vat: 2500,
			vat_amount: 500,
			net_amount: 2000,
		})
		expect(figures.no_vat).toEqual({ lines: 1, amount: 385 })
		expect(figures.vat_balance).toBe(125)
		expect(figures.complete).toBe(false)
		expect(figures.uncalculated_lines).toEqual({ lines: 1, amount_incl_vat: 100 })
	})

	it('are the same totals as the VAT report of the same year, never a second set', () => {
		expect(figures.purchases.vat_amount).toBe(report.totals.input_vat)
		expect(figures.sales.vat_amount).toBe(report.totals.output_vat)
		expect(figures.complete).toBe(report.totals.complete)
		expect(figures.uncalculated_lines.lines).toBe(report.totals.uncalculated_lines)
		expect(figures.figures_hash).toBe(report.figures_hash)
		expect([figures.from, figures.to]).toEqual([report.from, report.to])
		// Every counted line of the report is in exactly one group of the figures.
		const counted = figures.purchases.lines + figures.sales.lines + figures.no_vat.lines
		const inReport = report.lines
			.filter((l) => l.direction !== 'unknown')
			.reduce((sum, l) => sum + l.lines, 0)
		expect(counted).toBe(inReport)
		expect(counted + figures.uncalculated_lines.lines).toBe(
			report.lines.reduce((sum, l) => sum + l.lines, 0),
		)
	})

	it('count nothing for a reversed line, its counter-posting or an unbooked draft', () => {
		expect(figures.purchases.lines).toBe(2)
		expect(figures.purchases.amount_incl_vat).toBe(1875)
	})

	it('are all zero and complete for a year with nothing booked', () => {
		const empty = buildYearEndFigures(
			buildVatReport({
				from: '2026-01-01',
				to: '2026-12-31',
				items: [],
				figuresHash: 'b'.repeat(64),
			}),
		)
		expect(empty.sales.lines + empty.purchases.lines + empty.no_vat.lines).toBe(0)
		expect(empty.vat_balance).toBe(0)
		expect(empty.complete).toBe(true)
	})

	it('say they are a draft that files nothing', () => {
		expect(figures.notice).toBe(YEAR_END_FIGURES_NOTICE)
		expect(figures.notice).toMatch(/not the annual report and not a tax return/)
		expect(figures.notice).toMatch(/this files nothing/)
		expect(figures.notice).not.toMatch(/\b(was|were|been) (filed|signed)\b/)
	})
})
