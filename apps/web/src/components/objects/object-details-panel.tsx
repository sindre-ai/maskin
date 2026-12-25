import { ActorAvatar } from '@/components/shared/actor-avatar'
import { RelativeTime } from '@/components/shared/relative-time'
import { useActors } from '@/hooks/use-actors'
import type { ObjectWorkState } from '@/hooks/use-object-work-state'
import type { ObjectResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'

interface DetailRow {
	key: 'driver' | 'session' | 'tasks' | 'bet' | 'updated'
	label: string
	value: ReactNode
}

function useDetailRows(
	object: ObjectResponse,
	workspaceId: string,
	workState: ObjectWorkState,
): DetailRow[] {
	const { data: actors } = useActors(workspaceId)
	const driver = actors?.find((a) => a.id === object.driver)
	const isBet = object.type === 'bet'
	const running = workState.result?.byState?.working.length ?? 0

	let session: ReactNode = 'None running'
	if (isBet) {
		session =
			workState.status === 'ready' ? (running > 0 ? `${running} running` : 'None running') : '…'
	} else if (object.activeSessionId) {
		session = (
			<Link
				to="/$workspaceId/sessions/$sessionId"
				params={{ workspaceId, sessionId: object.activeSessionId }}
				className="font-medium text-foreground hover:underline"
			>
				Live session
			</Link>
		)
	} else if (object.last_session) {
		session = (
			<Link
				to="/$workspaceId/sessions/$sessionId"
				params={{ workspaceId, sessionId: object.last_session.id }}
				className="font-medium text-foreground hover:underline"
			>
				Last session
			</Link>
		)
	}

	// Same order for every type. The third row is the bet's tasks or the task's bet; a type with
	// neither (an insight) has no third row, and the rest keep their places.
	const rows: DetailRow[] = [
		{
			key: 'driver',
			label: 'Driver',
			value: driver ? (
				<span className="inline-flex min-w-0 items-center gap-1.5">
					<ActorAvatar
						id={driver.id}
						name={driver.name}
						type={driver.type}
						size="sm"
						className="size-5 shrink-0 text-[8.5px]"
					/>
					<span className="truncate">{driver.name}</span>
				</span>
			) : (
				<span className="text-muted-foreground">No driver</span>
			),
		},
		{ key: 'session', label: 'Session', value: session },
	]
	if (isBet) {
		rows.push({
			key: 'tasks',
			label: 'Tasks',
			value:
				workState.status === 'ready' && workState.result
					? `${workState.result.done ?? 0} of ${workState.result.total ?? 0} done`
					: '…',
		})
	} else if (object.type === 'task' && workState.parentBet) {
		rows.push({
			key: 'bet',
			label: 'Bet',
			value: (
				<Link
					to="/$workspaceId/objects/$objectId"
					params={{ workspaceId, objectId: workState.parentBet.id }}
					className="block truncate font-medium text-foreground hover:underline"
				>
					{workState.parentBet.title ?? 'Untitled'}
				</Link>
			),
		})
	}
	rows.push({
		key: 'updated',
		label: 'Updated',
		value: <RelativeTime date={object.updatedAt} />,
	})
	return rows
}

/**
 * The Details panel of the shared object page: 280px from 1024px, rows Driver, Session, Tasks or
 * Bet, Updated. Below 1024px it is hidden and `ObjectDetailsInline` carries Driver and Updated
 * under the title.
 */
export function ObjectDetailsPanel({
	object,
	workspaceId,
	workState,
}: {
	object: ObjectResponse
	workspaceId: string
	workState: ObjectWorkState
}) {
	const rows = useDetailRows(object, workspaceId, workState)
	return (
		<aside
			aria-label="Details"
			data-details-panel
			className="sticky top-0 hidden w-[280px] shrink-0 self-start lg:block"
		>
			<h2 className="mb-2 font-mono text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
				Details
			</h2>
			<dl className="divide-y divide-border rounded-xl border border-border text-[13px]">
				{rows.map((row) => (
					<div key={row.key} className="flex items-center gap-3 px-3 py-2.5">
						<dt className="w-[72px] shrink-0 text-muted-foreground">{row.label}</dt>
						<dd className="min-w-0 flex-1">{row.value}</dd>
					</div>
				))}
			</dl>
		</aside>
	)
}

/** Driver and Updated, under the title, for widths where the panel is hidden. */
export function ObjectDetailsInline({
	object,
	workspaceId,
	workState,
	className,
}: {
	object: ObjectResponse
	workspaceId: string
	workState: ObjectWorkState
	className?: string
}) {
	const rows = useDetailRows(object, workspaceId, workState).filter(
		(r) => r.key === 'driver' || r.key === 'updated',
	)
	return (
		<dl
			data-details-inline
			className={cn('flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] lg:hidden', className)}
		>
			{rows.map((row) => (
				<div key={row.key} className="flex min-w-0 items-center gap-1.5">
					<dt className="text-muted-foreground">{row.label}</dt>
					<dd className="min-w-0">{row.value}</dd>
				</div>
			))}
		</dl>
	)
}
