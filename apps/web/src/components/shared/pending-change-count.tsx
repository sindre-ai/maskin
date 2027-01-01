import { usePendingCount } from '@/hooks/use-pending-item-changes'
import type { PendingItemKind } from '@/lib/api'
import { useWorkspace } from '@/lib/workspace-context'
import { useTranslation } from 'react-i18next'

/**
 * "N changes waiting for approval" above an Agents or Triggers list, so a person knows to look.
 * Nothing is drawn at zero, or while the `item-lock` flag is off.
 */
export function PendingChangeCount({ kind }: { kind: PendingItemKind }) {
	const { t } = useTranslation('leftovers')
	const { workspaceId } = useWorkspace()
	const { data } = usePendingCount(workspaceId, kind)
	const count = data?.count ?? 0
	if (count === 0) return null
	return (
		<output className="block rounded-md border border-brand/40 bg-brand-subtle px-3 py-2 text-[13px] text-brand-subtle-foreground">
			{t('mergechat.pending.count', {
				count,
				kindOne: t(`mergechat.pending.kind.${kind}`),
				kindMany: t(`mergechat.pending.kinds.${kind}`),
			})}
		</output>
	)
}

/** A small mark on a row whose item has a change waiting. */
export function PendingChangeBadge({ kind, id }: { kind: PendingItemKind; id: string }) {
	const { t } = useTranslation('leftovers')
	const { workspaceId } = useWorkspace()
	const { data } = usePendingCount(workspaceId, kind)
	if (!data?.entity_ids.includes(id)) return null
	return (
		<span className="shrink-0 rounded-full bg-brand-subtle px-2 py-0.5 text-[11.5px] font-medium text-brand-subtle-foreground">
			{t('mergechat.pending.badge')}
		</span>
	)
}
