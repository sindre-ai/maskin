import { usePendingCount } from '@/hooks/use-pending-item-changes'
import type { PendingItemKind } from '@/lib/api'
import { useWorkspace } from '@/lib/workspace-context'

/**
 * "N changes waiting for approval" above an Agents or Triggers list, so a person knows to look.
 * Nothing is drawn at zero, or while the `item-lock` flag is off.
 */
export function PendingChangeCount({ kind }: { kind: PendingItemKind }) {
	const { workspaceId } = useWorkspace()
	const { data } = usePendingCount(workspaceId, kind)
	const count = data?.count ?? 0
	if (count === 0) return null
	return (
		<output className="block rounded-md border border-brand/40 bg-brand-subtle px-3 py-2 text-[13px] text-brand-subtle-foreground">
			{count === 1
				? `1 change is waiting for approval on a locked ${kind}.`
				: `${count} changes are waiting for approval on locked ${kind}s.`}
		</output>
	)
}

/** A small mark on a row whose item has a change waiting. */
export function PendingChangeBadge({ kind, id }: { kind: PendingItemKind; id: string }) {
	const { workspaceId } = useWorkspace()
	const { data } = usePendingCount(workspaceId, kind)
	if (!data?.entity_ids.includes(id)) return null
	return (
		<span className="shrink-0 rounded-full bg-brand-subtle px-2 py-0.5 text-[11.5px] font-medium text-brand-subtle-foreground">
			Change waiting
		</span>
	)
}
