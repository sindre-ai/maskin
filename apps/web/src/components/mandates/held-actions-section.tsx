import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { useHeldActionTap, useHeldActions } from '@/hooks/use-mandates'
import type { HeldActionRow } from '@/lib/api'
import { cn } from '@/lib/cn'
import { AlertTriangle, Check, Clock, X } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

/** Rows shown before "Show more". */
const FIRST_PAGE = 20

/** "slack_message" reads "slack message". */
function plainKind(kind: string): string {
	return kind.replace(/_/g, ' ')
}

const isWaiting = (row: HeldActionRow) => row.status === 'held' || row.status === 'claimed'

/** The circle on the left of a row. Status is never colour alone: the icon says it too. */
function StatusCircle({ status }: { status: HeldActionRow['status'] }) {
	const base = 'flex size-6 shrink-0 items-center justify-center rounded-full'
	switch (status) {
		case 'held':
		case 'claimed':
			return (
				<span className={cn(base, 'bg-ask-surface text-warning')} aria-hidden="true">
					<Clock className="size-3.5" />
				</span>
			)
		case 'released':
			return (
				<span className={cn(base, 'bg-success/15 text-success')} aria-hidden="true">
					<Check className="size-3.5" />
				</span>
			)
		case 'cancelled':
			return (
				<span className={cn(base, 'bg-muted text-muted-foreground')} aria-hidden="true">
					<X className="size-3.5" />
				</span>
			)
		default:
			return (
				<span className={cn(base, 'bg-muted text-muted-foreground')} aria-hidden="true">
					<AlertTriangle className="size-3.5" />
				</span>
			)
	}
}

/**
 * Held actions on the Agents tab of the access page: every action waiting in its window, then what
 * settled in the last 7 days. Each row shows the sentence the held-sends API wrote, unchanged, and
 * the one tap that is open: Cancel it while it waits, Mark wrong after it went, never Cancel after
 * release. Layout follows the Product Designer's held-list frames.
 */
export function HeldActionsSection({ workspaceId }: { workspaceId: string }) {
	const query = useHeldActions(workspaceId)
	const tap = useHeldActionTap(workspaceId)
	const [failed, setFailed] = useState<string | null>(null)
	const [markedWrong, setMarkedWrong] = useState<ReadonlySet<string>>(new Set())
	const [showAll, setShowAll] = useState(false)

	const rows = query.data?.held_sends ?? []
	const waiting = rows.filter(isWaiting).length

	const press = (row: HeldActionRow, which: 'cancel' | 'mark_wrong') => {
		setFailed(null)
		tap.mutate(
			{ id: row.id, tap: which },
			{
				onSuccess: () => {
					if (which === 'mark_wrong') setMarkedWrong((prev) => new Set(prev).add(row.id))
					toast.success(which === 'cancel' ? 'Cancelled.' : 'Marked wrong.')
				},
				onError: () => setFailed(row.id),
			},
		)
	}

	let body: React.ReactNode
	if (query.isLoading) {
		body = (
			<div className="mt-3 space-y-2" aria-busy="true" aria-label="Loading held actions">
				{[0, 1, 2].map((i) => (
					<Skeleton key={i} className="h-14 w-full rounded-lg" />
				))}
			</div>
		)
	} else if (query.error || !query.data) {
		body = (
			<div
				role="alert"
				className="mt-3 flex flex-col items-start gap-2 rounded-lg border border-border bg-card p-4"
			>
				<p className="text-sm font-medium text-foreground">Couldn't load held actions</p>
				<p className="text-sm text-muted-foreground">Nothing changed. Try again.</p>
				<Button variant="outline" size="sm" onClick={() => void query.refetch()}>
					Try again
				</Button>
			</div>
		)
	} else if (rows.length === 0) {
		body = (
			<div className="mt-3 flex flex-col items-center rounded-lg border border-dashed border-border bg-card px-4 py-8 text-center">
				<span className="mb-2 flex size-8 items-center justify-center rounded-full bg-muted text-muted-foreground">
					<Clock className="size-4" aria-hidden="true" />
				</span>
				<p className="text-sm font-medium text-foreground">Nothing held</p>
				<p className="text-sm text-muted-foreground">Actions that wait to go out show up here.</p>
			</div>
		)
	} else {
		const shown = showAll ? rows : rows.slice(0, FIRST_PAGE)
		body = (
			<>
				<ul className="mt-3 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
					{shown.map((row) => {
						const pending = tap.isPending && tap.variables?.id === row.id
						const wrong = markedWrong.has(row.id)
						const action = plainKind(row.kind)
						const name = row.agent_name ?? 'An agent'
						const label = row.actions.cancel
							? 'Cancel it'
							: row.actions.mark_wrong && !wrong
								? 'Mark wrong'
								: null
						return (
							<li
								key={row.id}
								className={cn(
									'flex flex-col gap-2 p-3 lg:flex-row lg:items-center lg:justify-between',
									isWaiting(row) && 'bg-ask-surface',
								)}
							>
								<div className="flex min-w-0 items-start gap-3">
									<StatusCircle status={row.status} />
									<div className="min-w-0">
										<p className="text-sm font-medium text-foreground">
											{name}: {action}
										</p>
										<p
											className={cn(
												'text-sm',
												isWaiting(row) ? 'font-semibold text-warning' : 'text-muted-foreground',
											)}
										>
											{row.status_line}
											{wrong ? (
												<span className="ml-2 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-foreground">
													Marked wrong
												</span>
											) : null}
										</p>
										{failed === row.id ? (
											<p role="alert" className="text-sm text-error">
												Could not do that. Nothing changed.
											</p>
										) : null}
									</div>
								</div>
								{label ? (
									<Button
										variant="outline"
										size="sm"
										className="ml-9 self-start text-foreground max-lg:h-11 lg:ml-0 lg:shrink-0"
										aria-label={`${label}: ${name} ${action}`}
										disabled={pending}
										onClick={() => press(row, row.actions.cancel ? 'cancel' : 'mark_wrong')}
									>
										{pending ? <Spinner /> : null}
										{label}
									</Button>
								) : null}
							</li>
						)
					})}
				</ul>
				{!showAll && rows.length > FIRST_PAGE ? (
					<Button variant="ghost" size="sm" className="mt-2" onClick={() => setShowAll(true)}>
						Show more
					</Button>
				) : null}
			</>
		)
	}

	return (
		<section aria-labelledby="held-actions-title" className="mb-6">
			<div className="flex items-center gap-2">
				<h3 id="held-actions-title" className="text-sm font-semibold text-foreground">
					Held actions
				</h3>
				{waiting > 0 ? (
					<span className="rounded-full bg-ask-surface px-2 py-0.5 text-xs font-medium text-warning">
						{waiting} waiting
					</span>
				) : null}
			</div>
			{body}
		</section>
	)
}
