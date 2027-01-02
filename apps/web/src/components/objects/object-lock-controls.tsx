import { PendingChangeCard } from '@/components/shared/pending-change-card'
import { useCanWrite } from '@/hooks/use-can-write'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useUpdateObject } from '@/hooks/use-objects'
import type { ObjectResponse } from '@/lib/api'
import { Lock } from 'lucide-react'
import { toast } from 'sonner'

/**
 * The lock on an item or a flow. It is stored at metadata.edit_locked and one tap saves it. The
 * Lock switch lives in the overflow menu (AuxiliaryActionMenu on an item, the flow page's own
 * menu on a flow); this hook is what those menus call. Nothing is offered while the `item-lock`
 * flag is off for this person.
 */
export function useObjectLock(object: ObjectResponse | undefined, workspaceId: string) {
	const enabled = useFeatureFlag('item-lock')
	const canWrite = useCanWrite()
	const update = useUpdateObject(workspaceId)
	const locked = object?.metadata?.edit_locked === true
	const label = object?.type === 'loop' ? 'flow' : 'item'

	return {
		enabled: enabled && !!object,
		locked,
		canWrite,
		pending: update.isPending,
		setLocked: (next: boolean) =>
			object &&
			update.mutate(
				{ id: object.id, data: { metadata: { edit_locked: next } } },
				{ onError: () => toast.error(`Couldn't change the lock for this ${label}`) },
			),
	}
}

/** The Locked badge for the meta line. Drawn only while the item is locked and the flag is on. */
export function ObjectLockedBadge({ object }: { object: ObjectResponse }) {
	const enabled = useFeatureFlag('item-lock')
	if (!enabled || object.metadata?.edit_locked !== true) return null
	return (
		<span
			data-testid="locked-badge"
			className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[11.5px] font-medium text-muted-foreground"
		>
			<Lock size={11} aria-hidden />
			Locked
		</span>
	)
}

/**
 * The change an agent asked for while the item was locked, with Approve and Reject. It stays on the
 * page whenever one is waiting and draws nothing (no row, no margin) when none is. With `showBadge`
 * the Locked badge sits above it, for pages with no meta line (the flow page).
 */
export function ObjectLockControls({
	object,
	showBadge = false,
}: {
	object: ObjectResponse
	showBadge?: boolean
}) {
	const enabled = useFeatureFlag('item-lock')
	if (!enabled) return null

	return (
		<div className="mt-3 flex flex-col items-start gap-3 empty:hidden">
			{showBadge && <ObjectLockedBadge object={object} />}
			{/* locked is false on purpose: the "Locked, nothing waiting" line is the badge's job now. */}
			<PendingChangeCard kind="object" id={object.id} locked={false} />
		</div>
	)
}
