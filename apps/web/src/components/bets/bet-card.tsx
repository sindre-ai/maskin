import type { ObjectResponse } from '@/lib/api'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { RelativeTime } from '../shared/relative-time'
import { StatusBadge } from '../shared/status-badge'

const STATUS_HINTS: Record<string, string> = {
	proposed: 'home.bets.hint.proposed',
	opportunity: 'home.bets.hint.opportunity',
	paused: 'home.bets.hint.paused',
}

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
	const { t } = useTranslation('leftovers')
	const hint = STATUS_HINTS[bet.status]

	return (
		<Link
			to="/$workspaceId/objects/$objectId"
			params={{ workspaceId, objectId: bet.id }}
			className="block rounded-lg border border-border bg-card p-4 shadow-md hover:border-border hover:bg-accent/30 hover:shadow-lg transition-all"
		>
			<div className="flex items-start justify-between gap-2">
				<h3 className="min-w-0 flex-1 text-sm font-medium text-foreground leading-tight truncate">
					{bet.title || t('home.bets.untitled')}
				</h3>
				<StatusBadge status={bet.status} className="shrink-0" />
			</div>
			{hint && <p className="mt-1.5 text-[11px] text-muted-foreground/70 italic">{t(hint)}</p>}
			<div className="mt-2 flex items-center gap-3 text-xs text-muted-foreground">
				<span>{t('home.bets.insights', { count: insightCount })}</span>
				<span className="text-border">·</span>
				<span>{t('home.bets.tasks', { count: taskCount })}</span>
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
