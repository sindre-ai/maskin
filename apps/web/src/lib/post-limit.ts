import { useDraftEdit } from '@/hooks/use-draft-editor'
import i18n from '@/lib/i18n'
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

/** The one over-limit line, on every card that shows a post. */
export function overLimitMessage(over: number): string {
	return i18n.t('leftovers:sweep.postLimit.over', { count: over })
}

/** The label an Instagram post without a picture carries on the preview's missing list. */
const PICTURE_MISSING = 'Picture'

/** Instagram cannot publish text only: the post is missing its picture and cannot be approved. */
export const NO_PICTURE_MESSAGE =
	'No picture. Ask the agent to attach one before this can be approved.'

/** The same sentence in the interface language. Prefer this over the constant in anything a person reads. */
export function noPictureMessage(): string {
	return i18n.t('leftovers:sweep.postLimit.noPicture')
}

export function lacksPicture(preview: Pick<ObjectPreview, 'missing'> | null | undefined): boolean {
	return Boolean(preview?.missing.includes(PICTURE_MISSING))
}

/**
 * The same for a draft on a card: the text the person has typed and not approved yet, or the
 * text the draft has now. A person cannot approve a post that is over the limit.
 */
export function useDraftPostLimit(draft: {
	object_id?: string
	body?: string
	preview?: ObjectPreview
}): { limit: number | null; over: number; length: number; lacksPicture: boolean } {
	const edit = useDraftEdit(draft.object_id ?? '')
	const text = edit ?? draft.preview?.body ?? draft.body ?? ''
	return {
		...postLimitOf(draft.preview, text),
		length: text.length,
		lacksPicture: lacksPicture(draft.preview),
	}
}
