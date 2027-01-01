import { EditLockToggle } from '@/components/shared/edit-lock-toggle'
import { PendingChangeCard } from '@/components/shared/pending-change-card'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useUpdateObject } from '@/hooks/use-objects'
import type { ObjectResponse } from '@/lib/api'
import { Lock } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

/**
 * The lock on an item or a flow: the Lock switch, a Locked badge, and the change an agent asked for
 * while it was locked, with Approve and Reject. A flow is an object of type loop, so its page uses
 * this too. The lock is stored at metadata.edit_locked and one tap saves it. Nothing is drawn while
 * the `item-lock` flag is off for this person.
 */
export function ObjectLockControls({
	object,
	workspaceId,
}: {
	object: ObjectResponse
	workspaceId: string
}) {
	const { t } = useTranslation('objects')
	const enabled = useFeatureFlag('item-lock')
	const update = useUpdateObject(workspaceId)
	if (!enabled) return null

	const locked = object.metadata?.edit_locked === true
	const label = object.type === 'loop' ? 'flow' : 'item'

	return (
		<div className="mt-3 flex flex-col gap-3">
			<div className="flex flex-wrap items-center gap-3">
				<EditLockToggle
					itemLabel={label}
					locked={locked}
					pending={update.isPending}
					onChange={(next) =>
						update.mutate(
							{ id: object.id, data: { metadata: { edit_locked: next } } },
							{ onError: () => toast.error(t(`lockControls.failed.${label}`)) },
						)
					}
				/>
				{locked && (
					<span
						data-testid="locked-badge"
						className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[11.5px] font-medium text-muted-foreground"
					>
						<Lock size={11} aria-hidden />
						{t('lockControls.locked')}
					</span>
				)}
			</div>
			<PendingChangeCard kind="object" id={object.id} locked={locked} />
		</div>
	)
}
