import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { cn } from '@/lib/cn'
import { mcpViaLabel } from '@maskin/shared'

/**
 * A small "via Claude" mark next to a person's name on something an outside tool wrote through MCP
 * on their behalf, so it no longer reads as if they typed it. `via` is the key the server stored
 * with the write (event data or message metadata). Nothing renders when it is missing, unknown, or
 * the mcp-via-label flag is off, which covers writes from the web app and from Maskin's own agents.
 */
export function ViaChip({ via, className }: { via: unknown; className?: string }) {
	const enabled = useFeatureFlag('mcp-via-label')
	const label = mcpViaLabel(via)
	if (!enabled || !label) return null
	return (
		<span
			data-testid="via-chip"
			title="Written by an outside tool on this person's behalf"
			className={cn('shrink-0 text-xs font-normal text-muted-foreground', className)}
		>
			{label}
		</span>
	)
}
