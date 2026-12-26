import type { ObjectWorkState } from '@/hooks/use-object-work-state'
import { toWorkItem } from '@/hooks/use-object-work-state'
import { cn } from '@/lib/cn'
import { deriveTaskWorkState } from '@/lib/work-state'
import { Link } from '@tanstack/react-router'
import { WORK_STATE_WORD } from './object-state-banner'

const DOT: Record<string, string> = {
	working: 'bg-success',
	waiting: 'bg-error',
	stalled: 'bg-warning',
	idle: 'border border-muted-foreground bg-transparent',
	done: 'bg-success',
}

/**
 * Tasks on a bet that has child tasks: each task with its own state. Draws nothing for a bet with
 * no tasks and for every other type. Progress is the existing BetProgressCard above it.
 */
export function ObjectTasksSection({
	workspaceId,
	workState,
}: {
	workspaceId: string
	workState: ObjectWorkState
}) {
	const tasks = workState.tasks
	if (workState.status !== 'ready' || tasks.length === 0) return null
	return (
		<section aria-label="Tasks" className="mt-6">
			<h2 className="font-mono text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
				Tasks
			</h2>
			<ul className="mt-1.5 divide-y divide-border rounded-xl border border-border">
				{tasks.map((task) => {
					const { state } = deriveTaskWorkState(toWorkItem(task))
					return (
						<li key={task.id} className="flex items-center gap-2.5 px-3 py-2 text-[13px]">
							<span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', DOT[state])} />
							<Link
								to="/$workspaceId/objects/$objectId"
								params={{ workspaceId, objectId: task.id }}
								className={cn(
									'min-w-0 flex-1 truncate hover:underline',
									state === 'done' && 'text-muted-foreground',
								)}
							>
								{task.title ?? 'Untitled'}
							</Link>
							<span className="shrink-0 text-[12px] text-muted-foreground">
								{WORK_STATE_WORD[state]}
							</span>
						</li>
					)
				})}
			</ul>
		</section>
	)
}
