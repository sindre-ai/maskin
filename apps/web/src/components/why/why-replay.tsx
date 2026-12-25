import { Button } from '@/components/ui/button'
import { useGateReplay } from '@/hooks/use-gate-records'
import { cn } from '@/lib/cn'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { controlLabel, replayValue } from './why-labels'

/**
 * Replay: what this decision would be under today's rules, then and now side by side, one row per
 * control. It reads only: nothing is sent, released or changed, and the checker is not called.
 */
export function WhyReplay({ workspaceId, eventId }: { workspaceId: string; eventId: number }) {
	const { t } = useTranslation('leftovers')
	const [open, setOpen] = useState(false)
	const query = useGateReplay(workspaceId, eventId, open)

	return (
		<div className="flex flex-col gap-3">
			<div>
				<Button
					type="button"
					variant="outline"
					size="sm"
					onClick={() => setOpen((v) => !v)}
					aria-expanded={open}
				>
					{open ? t('home.why.replay.hide') : t('home.why.replay.show')}
				</Button>
			</div>
			{open && query.isPending && (
				<p className="text-xs text-muted-foreground">{t('home.why.replay.running')}</p>
			)}
			{open && query.isError && (
				<p className="text-xs text-muted-foreground">{t('home.why.replay.failed')}</p>
			)}
			{open && query.data?.status === 'inputs_not_recorded' && (
				<p className="text-sm text-foreground">{query.data.message}</p>
			)}
			{open && query.data?.status === 'ok' && (
				<div className="flex flex-col gap-2">
					<p className="text-sm font-medium text-foreground">{query.data.summary}</p>
					<p className="text-xs text-muted-foreground">{t('home.why.replay.readsOnly')}</p>
					<div className="overflow-hidden rounded-lg border border-border">
						<div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)] gap-x-4 border-b border-border bg-muted px-3 py-2 text-xs font-medium text-muted-foreground">
							<span>{t('home.why.replay.control')}</span>
							<span>{t('home.why.replay.then')}</span>
							<span>{t('home.why.replay.now')}</span>
						</div>
						{query.data.rows.map((row) => (
							<div
								key={row.control}
								className={cn(
									'grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)] gap-x-4 border-b border-border px-3 py-2 text-sm last:border-b-0',
									row.differs && 'bg-accent',
								)}
							>
								<span className="text-foreground">{controlLabel(row.control)}</span>
								<span className="text-foreground">{replayValue(row.control, row.before)}</span>
								<span className="text-foreground">
									{replayValue(row.control, row.now)}
									{row.differs && (
										<span className="ml-2 text-xs font-medium text-muted-foreground">
											{t('home.why.replay.differs')}
										</span>
									)}
									{row.note && (
										<span className="mt-0.5 block text-xs text-muted-foreground">{row.note}</span>
									)}
								</span>
							</div>
						))}
					</div>
				</div>
			)}
		</div>
	)
}
