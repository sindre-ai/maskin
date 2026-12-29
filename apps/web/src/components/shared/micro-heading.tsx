import { cn } from '@/lib/cn'
import type { ReactNode } from 'react'

/**
 * The one small heading of the object page sections (Progress, Tasks): uppercase, tracked, with a
 * rule that fills the line. One component, so the sections cannot drift apart.
 */
export function MicroHeading({
	id,
	children,
	className,
}: {
	id?: string
	children: ReactNode
	className?: string
}) {
	return (
		<h2
			id={id}
			className={cn(
				'flex items-center gap-3 text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground',
				className,
			)}
		>
			{children}
			<span aria-hidden="true" className="h-px flex-1 bg-border" />
		</h2>
	)
}
