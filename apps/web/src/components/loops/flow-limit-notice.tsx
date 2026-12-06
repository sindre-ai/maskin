import { useFlowLimit } from '@/hooks/use-flow-limit'
import { Link } from '@tanstack/react-router'

/**
 * Shown where a person starts a new flow. Free is simply blocked at its cap; Starter gets a
 * warning that it has used all its flows. Renders nothing while there is room.
 */
export function FlowLimitNotice({ workspaceId }: { workspaceId: string }) {
	const limit = useFlowLimit(workspaceId)
	if (!limit.blocked || limit.cap === null) return null
	return (
		<div className="rounded-lg border border-border bg-muted p-3 text-sm">
			<p className="text-foreground">
				{limit.warn
					? `You are using all ${limit.cap} flows on your plan. A fourth needs an upgrade.`
					: `Your plan includes ${limit.cap} flows. Upgrade to create more.`}
			</p>
			<Link
				to="/$workspaceId/settings/billing"
				params={{ workspaceId }}
				className="mt-1 inline-block text-xs underline"
			>
				See plans
			</Link>
		</div>
	)
}
