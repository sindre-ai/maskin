import type { DoneWhen, GoAhead } from '@/lib/api'
import { cn } from '@/lib/cn'
import { ChevronRight } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DoneWhenProgress } from './done-when-lines'
import { GoAheadLine } from './go-ahead-line'

/**
 * One segment per line of the list, filled for each line that is true. Decorative: the count is in
 * the row's text.
 */
function SegmentBar({ doneWhen }: { doneWhen: DoneWhen }) {
	return (
		<span aria-hidden="true" className="flex w-24 shrink-0 items-center gap-0.5">
			{doneWhen.lines.map((line) => (
				<span
					key={line.id}
					className={cn(
						'h-1.5 min-w-0 flex-1 rounded-full',
						line.state === 'true' ? 'bg-success' : 'bg-border',
					)}
				/>
			))}
		</span>
	)
}

/**
 * `<DoneWhenRow>` — the one row under the Now card: "Done when: 3 of 6 true" with one bar segment
 * per line, and the go-ahead with Take back on the same row. The row is a button that opens the
 * lines. A list not yet approved reads "Done when: waiting for your approval, 6 lines" in the
 * warning colour. Renders NOTHING when the job has neither a list nor a go-ahead.
 */
export function DoneWhenRow({
	doneWhen,
	goAhead,
	objectId,
	workspaceId,
}: {
	doneWhen: DoneWhen | null | undefined
	goAhead: GoAhead | null | undefined
	objectId: string
	workspaceId: string
}) {
	const { t } = useTranslation('objects')
	const [open, setOpen] = useState(false)
	const panelId = useId()
	if (!doneWhen && !goAhead) return null
	const approved = doneWhen?.status === 'approved'

	return (
		<section data-done-when-row aria-label={t('detail.doneWhen.title')} className="mt-3">
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
				{doneWhen && (
					<button
						type="button"
						aria-expanded={open}
						aria-controls={panelId}
						onClick={() => setOpen((value) => !value)}
						className="-ml-1 flex min-h-8 min-w-0 items-center gap-2 rounded-md px-1 py-1 text-left sm:min-h-6 text-[12.5px] font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
					>
						<ChevronRight
							aria-hidden="true"
							className={cn(
								'size-3.5 shrink-0 text-muted-foreground transition-transform',
								open && 'rotate-90',
							)}
						/>
						<span className={approved ? 'text-foreground' : 'text-warning'}>
							{approved
								? t('detail.doneWhen.summary', { done: doneWhen.true_count, total: doneWhen.total })
								: t('detail.doneWhen.waiting', { count: doneWhen.total })}
						</span>
						{approved && <SegmentBar doneWhen={doneWhen} />}
					</button>
				)}
				<GoAheadLine
					goAhead={goAhead}
					objectId={objectId}
					workspaceId={workspaceId}
					className={cn('basis-full sm:basis-auto', doneWhen && 'sm:ml-auto')}
				/>
			</div>
			{doneWhen && open && (
				<div id={panelId} className="mt-2">
					<DoneWhenProgress doneWhen={doneWhen} objectId={objectId} workspaceId={workspaceId} />
				</div>
			)}
		</section>
	)
}
