import type { VatReport } from './vat-report'

/**
 * The year-end figures of the year-end pack. They are the VAT report of the whole accounting year
 * re-grouped by direction, and nothing else: every number here is a sum of lines of that report, so
 * the pack and the report can never show two different sets. A draft for the owner's own check.
 * Nothing here files, signs or calls Dinero's filing, SKAT or Erhvervsstyrelsen.
 */

export const YEAR_END_FIGURES_NOTICE =
	'Draft figures for checking, summed from the booked lines of the flow, not the annual report and not a tax return. Compare them with the reports in Dinero before you use them. The owner signs and files; this files nothing.'

const round2 = (n: number) => Math.round(n * 100) / 100

export interface YearEndAmounts {
	lines: number
	amount_incl_vat: number
	vat_amount: number
	net_amount: number
}

export interface YearEndFigures {
	from: string
	to: string
	/** Lines under an output VAT code (sales). */
	sales: YearEndAmounts
	/** Lines under an input VAT code (purchases and costs). */
	purchases: YearEndAmounts
	/** Lines with no VAT code or a code that carries no VAT. Gross only, there is no VAT to split. */
	no_vat: { lines: number; amount: number }
	/** Output VAT minus input VAT as booked. Positive: owed to Skat. Negative: to get back. */
	vat_balance: number
	/** False when a line uses a VAT code the report does not calculate: those are left out of the sums above. */
	complete: boolean
	uncalculated_lines: { lines: number; amount_incl_vat: number }
	/** The hash of the report these figures were summed from. */
	figures_hash: string
	notice: string
}

function sumDirection(report: VatReport, direction: 'input' | 'output'): YearEndAmounts {
	const picked = report.lines.filter((l) => l.direction === direction)
	const sum = (pick: (l: (typeof picked)[number]) => number) =>
		round2(picked.reduce((total, l) => total + pick(l), 0))
	return {
		lines: picked.reduce((total, l) => total + l.lines, 0),
		amount_incl_vat: sum((l) => l.amount_incl_vat),
		vat_amount: sum((l) => l.vat_amount ?? 0),
		net_amount: sum((l) => l.net_amount ?? 0),
	}
}

/** Re-groups a VAT report into the year-end figures. Pure: same report in, same figures out. */
export function buildYearEndFigures(report: VatReport): YearEndFigures {
	const sales = sumDirection(report, 'output')
	const purchases = sumDirection(report, 'input')
	const none = report.lines.filter((l) => l.direction === 'none')
	const unknown = report.lines.filter((l) => l.direction === 'unknown')
	return {
		from: report.from,
		to: report.to,
		sales,
		purchases,
		no_vat: {
			lines: none.reduce((total, l) => total + l.lines, 0),
			amount: round2(none.reduce((total, l) => total + l.amount_incl_vat, 0)),
		},
		vat_balance: round2(sales.vat_amount - purchases.vat_amount),
		complete: report.totals.complete,
		uncalculated_lines: {
			lines: unknown.reduce((total, l) => total + l.lines, 0),
			amount_incl_vat: round2(unknown.reduce((total, l) => total + l.amount_incl_vat, 0)),
		},
		figures_hash: report.figures_hash,
		notice: YEAR_END_FIGURES_NOTICE,
	}
}
