import { Button } from '@/components/ui/button'
import { useCanWrite } from '@/hooks/use-can-write'
import { useConfirmRelationship, useDeleteRelationship } from '@/hooks/use-relationships'
import type { ObjectResponse, RelationshipResponse } from '@/lib/api'
import { Link } from '@tanstack/react-router'
import { CopyCheck } from 'lucide-react'
import { useTranslation } from 'react-i18next'

interface PossibleDuplicateBannerProps {
	workspaceId: string
	objectId: string
	/** The pending duplicates links on this item, each with the item at the other end. */
	rows: { rel: RelationshipResponse; other: ObjectResponse }[]
}

/**
 * The possible-duplicate notice, one line per marked link under the item's meta row: the other
 * item, Confirm (the link becomes a normal duplicates link) and Remove (the link is deleted).
 * Neither changes either item. Same line shape as the open-question banner above it.
 */
export function PossibleDuplicateBanner({
	workspaceId,
	objectId,
	rows,
}: PossibleDuplicateBannerProps) {
	const { t } = useTranslation('objects')
	const canWrite = useCanWrite()
	const confirm = useConfirmRelationship(workspaceId, objectId)
	const remove = useDeleteRelationship(workspaceId, objectId)
	if (rows.length === 0) return null

	return (
		<div className="mt-3 flex flex-col gap-2">
			{rows.map(({ rel, other }) => {
				const title = other.title ?? t('detail.duplicate.untitled')
				return (
					<div
						key={rel.id}
						className="flex items-center gap-3 rounded-xl bg-secondary px-3.5 py-2.5 text-[13.5px] text-foreground"
					>
						<CopyCheck aria-hidden className="size-4 shrink-0 text-muted-foreground" />
						<p className="line-clamp-2 min-w-0 flex-1">
							<span className="font-semibold">{t('detail.duplicate.possible')}</span>{' '}
							<Link
								to="/$workspaceId/objects/$objectId"
								params={{ workspaceId, objectId: other.id }}
								className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
							>
								{title}
							</Link>
						</p>
						<Button
							size="sm"
							disabled={!canWrite || confirm.isPending || remove.isPending}
							onClick={() => confirm.mutate(rel.id)}
							aria-label={t('detail.duplicate.confirmLabel', { title })}
							className="h-7 shrink-0 rounded-lg px-3 text-[12px] font-semibold"
						>
							{t('detail.duplicate.confirm')}
						</Button>
						<Button
							size="sm"
							variant="outline"
							disabled={!canWrite || confirm.isPending || remove.isPending}
							onClick={() => remove.mutate(rel.id)}
							aria-label={t('detail.duplicate.removeLabel', { title })}
							className="h-7 shrink-0 rounded-lg px-3 text-[12px] font-semibold"
						>
							{t('detail.duplicate.remove')}
						</Button>
					</div>
				)
			})}
		</div>
	)
}
