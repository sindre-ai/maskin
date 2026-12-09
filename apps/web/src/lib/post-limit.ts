import { useDraftEdit } from '@/hooks/use-draft-editor'
import type { ObjectPreview } from '@maskin/shared'

/**
 * How far a post is over its network's own limit (LinkedIn 3,000, Instagram 2,200, Facebook
 * 63,206 characters; the limit comes with the preview). `limit` is null for a draft that is not a
 * post or has no limit; `over` is 0 while the text fits.
 */
export function postLimitOf(
	preview: Pick<ObjectPreview, 'kind' | 'maxLength'> | null | undefined,
	text: string,
): { limit: number | null; over: number } {
	const isPost = Boolean(preview?.kind.endsWith('_post'))
	const limit = isPost ? (preview?.maxLength ?? null) : null
	return { limit, over: limit !== null && text.length > limit ? text.length - limit : 0 }
}

/**
 * The same for a draft on a card: the text the person has typed and not approved yet, or the
 * text the draft has now. A person cannot approve a post that is over the limit.
 */
export function useDraftPostLimit(draft: {
	object_id?: string
	body?: string
	preview?: ObjectPreview
}): { limit: number | null; over: number; length: number } {
	const edit = useDraftEdit(draft.object_id ?? '')
	const text = edit ?? draft.preview?.body ?? draft.body ?? ''
	return { ...postLimitOf(draft.preview, text), length: text.length }
}
