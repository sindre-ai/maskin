import { cn } from '@/lib/cn'

/**
 * A small "AI" marker shown next to an agent's name wherever an agent speaks to
 * a person (chat bubbles, comments, activity rows), so nobody has to open the
 * agent's page to learn the author is an AI system (Art. 50(1) AI Act).
 */
export function AiBadge({ className }: { className?: string }) {
	return (
		<span
			title="AI agent"
			data-testid="ai-badge"
			className={cn(
				'inline-flex shrink-0 items-center rounded border border-border px-1 text-[10px] font-medium leading-4 text-muted-foreground',
				className,
			)}
		>
			AI<span className="sr-only"> agent</span>
		</span>
	)
}
