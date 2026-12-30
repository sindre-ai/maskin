import type { ObjectResponse } from '@/lib/api'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { RelativeTime } from '../shared/relative-time'
import { StatusBadge } from '../shared/status-badge'

const HINT_STATUSES = ['proposed', 'opportunity', 'paused']

export function BetCard({
	bet,
	workspaceId,
	insightCount,
	taskCount,
}: {
	bet: ObjectResponse
	workspaceId: string
	insightCount: number
	taskCount: number
}) {
	const { t } = useTranslation('objects')
	const hint = HINT_STATUSES.includes(bet.status) ? t(`related.bets.hint.${bet.status}`) : undefined

	return (
		<Link
			to="/$workspaceId/objects/$objectId"
			params={{ workspaceId, objectId: bet.id }}
			className="block rounded-lg border border-border bg-card p-4 shadow-md hover:border-border hover:bg-accent/30 hover:shadow-lg transition-all"
		>
			<div className="flex items-start justify-between gap-2">
				<h3 className="min-w-0 flex-1 text-sm font-medium text-foreground leading-tight truncate">
					{bet.title || t('related.bets.untitled')}
				</h3>
				<StatusBadge status={bet.status} className="shrink-0" />
			</div>
			{hint && <p className="mt-1.5 text-[11px] text-muted-foreground/70 italic">{hint}</p>}
			<div className="mt-2 flex items-center gap-3 text-xs text-muted-foreground">
				<span>{t('related.bets.insights', { count: insightCount })}</span>
				<span className="text-border">·</span>
				<span>{t('related.bets.tasks', { count: taskCount })}</span>
				{bet.updatedAt && (
					<>
						<span className="text-border">·</span>
						<RelativeTime date={bet.updatedAt} />
					</>
				)}
			</div>
		</Link>
	)
}
