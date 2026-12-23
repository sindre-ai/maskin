import { ApiError, api } from '@/lib/api'
import type { ObjectPreview } from '@maskin/shared'

/** The most drafts one batch card holds. More drafts make a second card. Same cap as the For You batch. */
export const DRAFT_BATCH_SIZE = 10

/** A draft as the card showed it: the object, its title and the preview whose hash is approved. */
export interface BatchDraft {
	objectId: string
	type: string
	title: string
	preview: ObjectPreview
}

/** What one tap did, draft by draft. A draft is in exactly one of the three lists. */
export interface BatchResult {
	approved: BatchDraft[]
	/** Edited after the card showed it: the server refused the old fingerprint, nothing was approved. */
	changed: BatchDraft[]
	/** Any other failure: nothing was approved for it. */
	failed: BatchDraft[]
}

/** Splits `items` into groups of at most `size`, keeping their order. */
export function chunk<T>(items: readonly T[], size = DRAFT_BATCH_SIZE): T[][] {
	const groups: T[][] = []
	for (let i = 0; i < items.length; i += size) groups.push(items.slice(i, i + size))
	return groups
}

/**
 * The person's yes to each draft, at the fingerprint of the text the card showed. Uses the same
 * approval route as a single card, once per draft, without naming the chat: the agent is told
 * once for the whole batch (see {@link batchApprovedMessage}). A draft that changed since the
 * card was drawn is refused by the server (409) and left out; the others still go through.
 */
export async function approveDraftBatch(drafts: readonly BatchDraft[]): Promise<BatchResult> {
	const result: BatchResult = { approved: [], changed: [], failed: [] }
	const outcomes = await Promise.all(
		drafts.map(async (draft) => {
			try {
				await api.objects.approve(draft.objectId, draft.preview.content_hash)
				return 'approved' as const
			} catch (error) {
				return error instanceof ApiError && error.status === 409
					? ('changed' as const)
					: ('failed' as const)
			}
		}),
	)
	drafts.forEach((draft, i) => result[outcomes[i] ?? 'failed'].push(draft))
	return result
}

/**
 * What the agent is told after a batch tap: once, for every draft. The text is read from each
 * object by the send tool, and an edit after the tap needs approving again, as with one card.
 */
export function batchApprovedMessage(result: BatchResult): string {
	const line = (d: BatchDraft) => `- "${d.title || 'Untitled'}" (object_id ${d.objectId})`
	const parts = [
		`Approved ${result.approved.length} draft${result.approved.length === 1 ? '' : 's'} from the card in this chat. Send each exactly as it reads. If the send tool takes an object_id, send it passing that object_id: the approved text is read from the object, and an edit made after this needs approving again.\n${result.approved.map(line).join('\n')}`,
	]
	if (result.changed.length > 0) {
		parts.push(
			`Not approved, because they changed after the card showed them (show them again):\n${result.changed.map(line).join('\n')}`,
		)
	}
	if (result.failed.length > 0) {
		parts.push(`Not approved, because the approval failed:\n${result.failed.map(line).join('\n')}`)
	}
	return parts.join('\n\n')
}
