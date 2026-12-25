import { useFlowLimit } from '@/hooks/use-flow-limit'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

/**
 * Shown where a person starts a new flow. Free is simply blocked at its cap; Starter gets a
 * warning that it has used all its flows. Renders nothing while there is room.
 */
export function FlowLimitNotice({ workspaceId }: { workspaceId: string }) {
	const { t } = useTranslation('agents')
	const limit = useFlowLimit(workspaceId)
	if (!limit.blocked || limit.cap === null) return null
	return (
		<div className="rounded-lg border border-border bg-muted p-3 text-sm">
			<p className="text-foreground">
				{limit.warn
					? t('flow.limit.warn', { cap: limit.cap })
					: t('flow.limit.blocked', { cap: limit.cap })}
			</p>
			<Link
				to="/$workspaceId/settings/billing"
				params={{ workspaceId }}
				className="mt-1 inline-block text-xs underline"
			>
				{t('flow.limit.seePlans')}
			</Link>
		</div>
	)
}
