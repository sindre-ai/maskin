import { EmptyState } from '@/components/shared/empty-state'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useHeldActionTap, useHeldActions } from '@/hooks/use-mandates'
import type { HeldActionRow } from '@/lib/api'
import { useState } from 'react'

/** "slack_message" reads "slack message". */
function plainKind(kind: string): string {
	return kind.replace(/_/g, ' ')
}

/**
 * Held actions on the access page: what waits in its window and what went out in the last day.
 * Each row shows the sentence the held-sends API wrote, unchanged, and the one tap that is open:
 * Cancel while it waits, Mark wrong after it went, never Cancel after release.
 */
export function HeldActionsSection({ workspaceId }: { workspaceId: string }) {
	const query = useHeldActions(workspaceId)
	const tap = useHeldActionTap(workspaceId)
	const [failed, setFailed] = useState<string | null>(null)

	if (query.isLoading || query.error || !query.data) return null
	const rows = query.data.held_sends

	const press = (row: HeldActionRow, which: 'cancel' | 'mark_wrong') => {
		setFailed(null)
		tap.mutate({ id: row.id, tap: which }, { onError: () => setFailed(row.id) })
	}

	return (
		<section aria-labelledby="held-actions-title" className="mt-8">
			<h2 id="held-actions-title" className="text-sm font-semibold text-foreground">
				Held actions
			</h2>
			<p className="mt-1 text-sm text-muted-foreground">
				Actions that wait before they go out, and what went out in the last day.
			</p>
			{rows.length === 0 ? (
				<EmptyState compact title="Nothing is waiting and nothing went out in the last day." />
			) : (
				<ul className="mt-3 divide-y divide-border rounded-lg border border-border bg-card">
					{rows.map((row) => {
						const pending = tap.isPending && tap.variables?.id === row.id
						return (
							<li
								key={row.id}
								className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between"
							>
								<div className="min-w-0">
									<p className="truncate text-sm font-medium text-foreground">
										{row.agent_name ?? 'An agent'}: {plainKind(row.kind)}
									</p>
									<p className="text-sm text-muted-foreground">{row.status_line}</p>
									{failed === row.id ? (
										<p role="alert" className="text-sm text-error">
											Could not do that. Nothing changed.
										</p>
									) : null}
								</div>
								{row.actions.cancel || row.actions.mark_wrong ? (
									<div className="flex shrink-0 gap-2">
										{row.actions.cancel ? (
											<Button
												variant="outline"
												size="sm"
												disabled={pending}
												onClick={() => press(row, 'cancel')}
											>
												{pending ? <Spinner /> : null}
												Cancel
											</Button>
										) : null}
										{row.actions.mark_wrong ? (
											<Button
												variant="outline"
												size="sm"
												disabled={pending}
												onClick={() => press(row, 'mark_wrong')}
											>
												{pending ? <Spinner /> : null}
												Mark wrong
											</Button>
										) : null}
									</div>
								) : null}
							</li>
						)
					})}
				</ul>
			)}
		</section>
	)
}
