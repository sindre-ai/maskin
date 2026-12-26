import { QueryState } from '@/components/shared/query-state'
import { Button } from '@/components/ui/button'
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from '@/components/ui/table'
import {
	saveBlob,
	useDineroVatCheckNote,
	useDineroVatReport,
	useDownloadDineroVatCsv,
} from '@/hooks/use-dinero-review'
import type { DineroVatLine, DineroVatReport } from '@/lib/api'
import i18n from '@/lib/i18n'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

export function money(n: number | null): string {
	return n === null ? '' : n.toLocaleString('da-DK', { minimumFractionDigits: 2 })
}

export function vatCodeLabel(code: string | null): string {
	return code
		? i18n.t('area:tools.dinero.vat_code', { code })
		: i18n.t('area:tools.dinero.no_vat_code')
}

/**
 * The draft VAT report for the period: the booked lines of the log summed per VAT code, with the
 * receipt and the log entry behind every line. It is for checking before the owner approves and
 * files in Dinero. Dinero files VAT itself, so nothing here files anything.
 */
export function DineroVatReportSection({
	workspaceId,
	from,
	to,
}: {
	workspaceId: string
	from: string
	to: string
}) {
	const { t } = useTranslation('area')
	const query = useDineroVatReport(workspaceId, from, to)
	const csv = useDownloadDineroVatCsv(workspaceId)
	const checkNote = useDineroVatCheckNote(workspaceId, from, to)

	return (
		<section aria-labelledby="dinero-vat-heading" className="flex flex-col gap-2">
			<h3 id="dinero-vat-heading" className="text-sm font-semibold text-foreground">
				{t('tools.dinero.vat_title')}
			</h3>
			<QueryState
				query={query}
				isEmpty={() => false}
				errorTitle={t('tools.dinero.vat_load_failed')}
			>
				{(report) => (
					<>
						<div className="flex items-center gap-2">
							<Button
								size="sm"
								variant="outline"
								disabled={csv.isPending}
								onClick={() => csv.mutate({ from, to })}
							>
								{t('tools.dinero.vat_download_csv')}
							</Button>
							<Button
								size="sm"
								variant="outline"
								onClick={() =>
									saveBlob(
										new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }),
										`vat-report-draft-${from}-${to}.json`,
									)
								}
							>
								{t('tools.dinero.vat_download_json')}
							</Button>
						</div>
						{checkNote.data?.note && (
							<p className="text-xs text-foreground">
								{t('tools.dinero.vat_check_note')}{' '}
								<Link
									to="/$workspaceId/objects/$objectId"
									params={{ workspaceId, objectId: checkNote.data.note.id }}
									className="underline"
								>
									{checkNote.data.note.title}
								</Link>
							</p>
						)}
						<VatReportBody report={report} />
					</>
				)}
			</QueryState>
		</section>
	)
}

function VatReportBody({ report }: { report: DineroVatReport }) {
	const { t } = useTranslation('area')
	return (
		<div className="flex flex-col gap-2">
			<p className="text-xs text-muted-foreground">{report.notice}</p>
			{report.lines.length === 0 ? (
				<p className="rounded-xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
					{t('tools.dinero.vat_empty')}
				</p>
			) : (
				<div className="rounded-xl border border-border bg-card">
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead className="min-w-40">{t('tools.dinero.vat_col_code')}</TableHead>
								<TableHead className="text-right">{t('tools.dinero.vat_col_lines')}</TableHead>
								<TableHead className="text-right">{t('tools.dinero.vat_col_incl')}</TableHead>
								<TableHead className="text-right">{t('tools.dinero.vat_col_vat')}</TableHead>
								<TableHead className="text-right">{t('tools.dinero.vat_col_net')}</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{report.lines.map((l) => (
								<VatCodeRows key={l.vat_code ?? 'none'} line={l} />
							))}
						</TableBody>
					</Table>
				</div>
			)}
			<p className="text-xs text-foreground">
				{t('tools.dinero.vat_totals', {
					input: money(report.totals.input_vat),
					output: money(report.totals.output_vat),
				})}
			</p>
			{!report.totals.complete && (
				<p className="text-xs text-muted-foreground">
					{t('tools.dinero.vat_uncalculated', { n: report.totals.uncalculated_lines })}
				</p>
			)}
			<p className="text-xs text-muted-foreground">{t('tools.dinero.vat_exports')}</p>
		</div>
	)
}

function VatCodeRows({ line }: { line: DineroVatLine }) {
	const { t } = useTranslation('area')
	const key = line.vat_code ?? 'none'
	return (
		<>
			<TableRow data-testid={`vat-code-${key}`}>
				<TableCell className="text-xs font-medium text-foreground">
					{vatCodeLabel(line.vat_code)}
					<span className="block font-normal text-muted-foreground">
						{t(`tools.dinero.direction_${line.direction}`)}
					</span>
				</TableCell>
				<TableCell className="text-right text-xs">{line.lines}</TableCell>
				<TableCell className="text-right text-xs">{money(line.amount_incl_vat)}</TableCell>
				<TableCell className="text-right text-xs">{money(line.vat_amount)}</TableCell>
				<TableCell className="text-right text-xs">{money(line.net_amount)}</TableCell>
			</TableRow>
			<TableRow>
				<TableCell colSpan={5} className="py-0">
					<details className="pb-2 text-xs">
						<summary className="cursor-pointer text-muted-foreground">
							{t('tools.dinero.vat_show_lines', { count: line.lines })}
						</summary>
						<ul className="mt-1 flex flex-col gap-0.5">
							{line.entries.map((e, i) => (
								<li key={`${e.event_id}-${i}`} data-testid={`vat-line-${e.event_id}`}>
									{e.voucher_date ?? ''} {e.description ?? ''} · {money(e.amount_incl_vat)}
									{e.vat_amount !== null
										? ` ${t('tools.dinero.vat_in_parens', { amount: money(e.vat_amount) })}`
										: ''}{' '}
									·{' '}
									{t('tools.dinero.vat_receipt', {
										receipt:
											e.receipt?.file_name ??
											e.receipt?.file_guid ??
											t('tools.dinero.vat_receipt_missing'),
									})}{' '}
									·{' '}
									<a className="underline" href={`#dinero-item-${e.event_id}`}>
										{t('tools.dinero.vat_log_entry', { id: e.event_id })}
									</a>
								</li>
							))}
						</ul>
					</details>
				</TableCell>
			</TableRow>
		</>
	)
}
