import { QueryState } from '@/components/shared/query-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from '@/components/ui/table'
import { useCanWrite } from '@/hooks/use-can-write'
import {
	useApproveDineroBooks,
	useDineroFilingHandoff,
	useDineroReviewLog,
	useReverseDineroItem,
} from '@/hooks/use-dinero-review'
import type { DineroFilingHandoff, DineroReviewItem, DineroReviewLog } from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import i18n from '@/lib/i18n'
import { uiLocale } from '@/lib/ui-language'
import { useWorkspace } from '@/lib/workspace-context'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DineroVatReportSection, money, vatCodeLabel } from './dinero-vat-report'

const DAY_MS = 86_400_000

const isoDay = (d: Date) => d.toISOString().slice(0, 10)

// The tools the flow can call in Dinero, each with a sentence in area:tools.dinero.tool.
const KNOWN_TOOLS = new Set([
	'CreatePurchaseVoucher',
	'CreateFinanceVoucher',
	'upload_file',
	'BookVoucher',
	'add_purchase_payment',
	'add_invoice_payment',
	'book_finance_voucher',
	'create_trade_offer',
	'send_trade_offer',
	'generate_invoice_from_trade_offer',
])

function actionLabel(item: DineroReviewItem): string {
	if (item.reverses_event_id !== null) {
		return i18n.t('area:tools.dinero.counter_posting_for', { id: item.reverses_event_id })
	}
	if (item.tool === 'CreateFinanceVoucher' && item.booked) {
		return i18n.t('area:tools.dinero.tool.book_finance_voucher')
	}
	return KNOWN_TOOLS.has(item.tool) ? i18n.t(`area:tools.dinero.tool.${item.tool}`) : item.tool
}

/** Only a person who is an admin or owner can open the review; the server refuses everyone else. */
export function useCanReview(): boolean {
	const { workspace } = useWorkspace()
	const canWrite = useCanWrite()
	const me = getStoredActor()
	return (
		canWrite && me?.type === 'human' && (workspace.role === 'owner' || workspace.role === 'admin')
	)
}

/**
 * Settings → Dinero review. One screen with the whole log of what the flow did in Dinero for a
 * period, what changed and what it flagged. A booked item can be reversed (Dinero cannot delete a
 * booked voucher, so this adds a counter-posting). At the end one button, Approve the books, which
 * closes the period on our side. Until it is pressed nothing leaves the flow.
 */
export function DineroReviewSection({ workspaceId }: { workspaceId: string }) {
	const { t } = useTranslation('area')
	const today = new Date()
	const [from, setFrom] = useState(isoDay(new Date(today.getTime() - 30 * DAY_MS)))
	const [to, setTo] = useState(isoDay(today))
	const canReview = useCanReview()
	const query = useDineroReviewLog(workspaceId, from, to)

	if (!canReview) {
		return <p className="text-xs text-muted-foreground">{t('tools.dinero.admin_only')}</p>
	}

	return (
		<section aria-labelledby="dinero-review-heading" className="flex flex-col gap-3">
			<div className="flex flex-col gap-1">
				<h2 id="dinero-review-heading" className="text-sm font-semibold text-foreground">
					{t('tools.dinero.title')}
				</h2>
				<p className="text-xs text-muted-foreground">{t('tools.dinero.intro')}</p>
			</div>
			<div className="flex flex-wrap items-center gap-2">
				<label
					htmlFor="dinero-review-from"
					className="flex items-center gap-1.5 text-xs text-muted-foreground"
				>
					{t('tools.dinero.from')}
					<Input
						id="dinero-review-from"
						type="date"
						className="h-8 w-36"
						value={from}
						max={to}
						onChange={(e) => e.target.value && setFrom(e.target.value)}
					/>
				</label>
				<label
					htmlFor="dinero-review-to"
					className="flex items-center gap-1.5 text-xs text-muted-foreground"
				>
					{t('tools.dinero.to')}
					<Input
						id="dinero-review-to"
						type="date"
						className="h-8 w-36"
						value={to}
						min={from}
						onChange={(e) => e.target.value && setTo(e.target.value)}
					/>
				</label>
			</div>
			<QueryState query={query} isEmpty={() => false} errorTitle={t('tools.dinero.load_failed')}>
				{(log) => <ReviewBody workspaceId={workspaceId} log={log} />}
			</QueryState>
		</section>
	)
}

function ReviewBody({ workspaceId, log }: { workspaceId: string; log: DineroReviewLog }) {
	const { t } = useTranslation('area')
	const reverse = useReverseDineroItem(workspaceId)
	const approve = useApproveDineroBooks(workspaceId)
	const handoff = useDineroFilingHandoff(workspaceId)
	const [reversing, setReversing] = useState<DineroReviewItem | null>(null)
	const [approving, setApproving] = useState(false)
	const closed = log.approval !== null
	const booked = log.items.filter((i) => i.booked && i.reversed_by_event_id === null).length

	return (
		<>
			{closed && log.approval && (
				<output className="block rounded-xl border border-border bg-card p-3 text-xs text-foreground">
					{t('tools.dinero.approved_notice', {
						from: log.from,
						to: log.to,
						date: new Date(log.approval.approved_at).toLocaleString(uiLocale()),
					})}
				</output>
			)}
			{closed && (
				<div className="flex flex-col gap-2">
					<div className="flex items-center justify-between gap-3">
						<p className="text-xs text-muted-foreground">{t('tools.dinero.ready_to_file')}</p>
						<Button
							size="sm"
							variant="outline"
							disabled={handoff.isPending}
							onClick={() => handoff.mutate({ from: log.from, to: log.to })}
						>
							{t('tools.dinero.get_handoff')}
						</Button>
					</div>
					{handoff.data && <FilingHandoff handoff={handoff.data} />}
				</div>
			)}
			{!closed && (
				<p className="text-xs text-muted-foreground">{t('tools.dinero.handoff_after_approval')}</p>
			)}
			<DineroVatReportSection workspaceId={workspaceId} from={log.from} to={log.to} />
			{log.truncated && (
				<p className="text-xs text-muted-foreground">{t('tools.dinero.truncated')}</p>
			)}
			{log.items.length === 0 ? (
				<p className="rounded-xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
					{t('tools.dinero.empty')}
				</p>
			) : (
				<div className="rounded-xl border border-border bg-card">
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead className="min-w-32">{t('tools.dinero.col_when')}</TableHead>
								<TableHead className="min-w-48">{t('tools.dinero.col_what')}</TableHead>
								<TableHead className="min-w-64">{t('tools.dinero.col_figures')}</TableHead>
								<TableHead className="min-w-40">{t('tools.dinero.col_said')}</TableHead>
								<TableHead className="min-w-28">{t('tools.dinero.col_state')}</TableHead>
								<TableHead className="w-28" />
							</TableRow>
						</TableHeader>
						<TableBody>
							{log.items.map((item) => (
								<TableRow
									key={item.event_id}
									id={`dinero-item-${item.event_id}`}
									data-testid={`dinero-item-${item.event_id}`}
								>
									<TableCell className="text-xs text-muted-foreground">
										{item.at ? new Date(item.at).toLocaleString(uiLocale()) : ''}
									</TableCell>
									<TableCell className="text-xs font-medium text-foreground">
										{actionLabel(item)}
										{item.voucher_date && (
											<span className="block font-normal text-muted-foreground">
												{t('tools.dinero.voucher_date', { date: item.voucher_date })}
											</span>
										)}
									</TableCell>
									<TableCell className="text-xs">
										{item.lines.length === 0 ? (
											<span className="text-muted-foreground">{t('tools.dinero.no_lines')}</span>
										) : (
											<ul className="flex flex-col gap-0.5">
												{item.lines.map((l, i) => (
													// biome-ignore lint/suspicious/noArrayIndexKey: the lines have no id
													<li key={i}>
														{money(l.amount)} {l.description ?? ''}
														<span className="text-muted-foreground">
															{[
																l.account !== null
																	? t('tools.dinero.line_account', { account: l.account })
																	: null,
																l.counter_account !== null
																	? t('tools.dinero.line_against', { account: l.counter_account })
																	: null,
																l.vat_code
																	? t('tools.dinero.line_vat', { code: l.vat_code })
																	: null,
															]
																.filter(Boolean)
																.map((t) => ` · ${t}`)
																.join('')}
														</span>
													</li>
												))}
											</ul>
										)}
									</TableCell>
									<TableCell className="max-w-64 truncate text-xs text-muted-foreground">
										{item.result ?? ''}
									</TableCell>
									<TableCell>
										<ItemState item={item} />
									</TableCell>
									<TableCell>
										{item.can_reverse && !closed && (
											<Button
												size="sm"
												variant="outline"
												disabled={reverse.isPending}
												onClick={() => setReversing(item)}
											>
												{t('tools.dinero.reverse')}
											</Button>
										)}
										{item.booked &&
											item.cannot_reverse_because &&
											item.reversed_by_event_id === null && (
												<span className="text-xs text-muted-foreground">
													{item.cannot_reverse_because}
												</span>
											)}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</div>
			)}
			<div className="flex items-center justify-end gap-3">
				<Button disabled={closed || approve.isPending} onClick={() => setApproving(true)}>
					{t('tools.dinero.approve')}
				</Button>
			</div>

			<Dialog open={reversing !== null} onOpenChange={(open) => !open && setReversing(null)}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t('tools.dinero.reverse_title')}</DialogTitle>
						<DialogDescription>
							{t('tools.dinero.reverse_description', { date: reversing?.voucher_date ?? '' })}
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button variant="outline" onClick={() => setReversing(null)}>
							{t('shared:action.cancel')}
						</Button>
						<Button
							disabled={reverse.isPending}
							onClick={() => {
								if (reversing)
									reverse.mutate(reversing.event_id, { onSettled: () => setReversing(null) })
							}}
						>
							{t('tools.dinero.reverse_confirm')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<Dialog open={approving} onOpenChange={setApproving}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t('tools.dinero.approve_title')}</DialogTitle>
						<DialogDescription>
							{t('tools.dinero.approve_description', {
								entries: log.items.length,
								booked,
								from: log.from,
								to: log.to,
							})}
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button variant="outline" onClick={() => setApproving(false)}>
							{t('shared:action.cancel')}
						</Button>
						<Button
							disabled={approve.isPending}
							onClick={() =>
								approve.mutate(
									{ from: log.from, to: log.to, figures_hash: log.figures_hash },
									{ onSettled: () => setApproving(false) },
								)
							}
						>
							{t('tools.dinero.approve')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	)
}

function FilingHandoff({ handoff }: { handoff: DineroFilingHandoff }) {
	const { t } = useTranslation('area')
	return (
		<section
			aria-label={t('tools.dinero.handoff_title')}
			className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3 text-xs text-foreground"
		>
			<h3 className="text-sm font-semibold">
				{t('tools.dinero.handoff_heading', { from: handoff.from, to: handoff.to })}
			</h3>
			<p className="text-muted-foreground">{handoff.figures_note}</p>
			{handoff.figures.length === 0 ? (
				<p className="text-muted-foreground">{t('tools.dinero.handoff_empty')}</p>
			) : (
				<ul className="flex flex-col gap-0.5">
					{handoff.figures.map((f) => (
						<li key={f.vat_code ?? 'none'}>
							{f.vat_amount !== null
								? t('tools.dinero.handoff_figure_with_vat', {
										code: vatCodeLabel(f.vat_code),
										amount: money(f.amount_incl_vat),
										vat: money(f.vat_amount),
										count: f.lines,
									})
								: t('tools.dinero.handoff_figure', {
										code: vatCodeLabel(f.vat_code),
										amount: money(f.amount_incl_vat),
										count: f.lines,
									})}
						</li>
					))}
				</ul>
			)}
			<ol className="list-decimal pl-4">
				{handoff.steps.map((s) => (
					<li key={s}>{s}</li>
				))}
			</ol>
			<ul className="flex flex-col gap-0.5 text-muted-foreground">
				{handoff.year_end_steps.map((s) => (
					<li key={s}>{s}</li>
				))}
			</ul>
			<p className="font-medium">{handoff.notice}</p>
		</section>
	)
}

function ItemState({ item }: { item: DineroReviewItem }) {
	const { t } = useTranslation('area')
	if (item.outcome !== 'success') {
		return <Badge variant="destructive">{t('tools.dinero.state_failed')}</Badge>
	}
	if (item.reversed_by_event_id !== null) {
		return <Badge variant="secondary">{t('tools.dinero.state_reversed')}</Badge>
	}
	if (item.reverses_event_id !== null) {
		return <Badge variant="secondary">{t('tools.dinero.state_counter_posting')}</Badge>
	}
	if (item.booked) return <Badge variant="live">{t('tools.dinero.state_booked')}</Badge>
	return <Badge variant="outline">{t('tools.dinero.state_draft')}</Badge>
}
