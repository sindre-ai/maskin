import { createHash } from 'node:crypto'
import type { Database } from '@maskin/db'
import { files, objects, relationships } from '@maskin/db/schema'
import type { ObjectPreview, PreviewMedia } from '@maskin/shared'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { readAttachmentIds } from './email-attachments'
import { buildObjectPreview, getDeliverableKind } from './object-preview'

/**
 * The pictures and video of a post, for the post card. They are also part of what an approval
 * is bound to: a post with pictures gets `content_hash` bound to the list of file ids, in order,
 * so adding, removing, swapping or reordering a picture withdraws an approval given before.
 * A post with no pictures hashes as it always did, so those approvals stay valid.
 *
 * Two sources, in this order:
 *  1. the ids in `metadata.attachment_file_ids`, in the order they are listed;
 *  2. files with an `attached` relationship from the object, oldest edge first.
 *
 * Only PNG, JPEG, WebP and GIF images and video count. A PDF is left out on purpose: a
 * carousel PDF repeats the PNG slides attached beside it. Files of another workspace never
 * appear, repeats are dropped, and the list stops at 20.
 */

export const PREVIEW_MEDIA_MAX = 20

/** The label an Instagram post without a picture adds to the preview's missing list. */
export const PICTURE_MISSING = 'Picture'

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function showable(mimeType: string): boolean {
	const type = mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
	return IMAGE_TYPES.has(type) || type.startsWith('video/')
}

export async function loadPreviewMedia(
	db: Database,
	workspaceId: string,
	objectId: string,
): Promise<PreviewMedia[]> {
	const [object] = await db
		.select({ metadata: objects.metadata })
		.from(objects)
		.where(and(eq(objects.id, objectId), eq(objects.workspaceId, workspaceId)))
		.limit(1)
	if (!object) return []

	const listed = readAttachmentIds(object.metadata).filter((id) => UUID.test(id))
	const listedRows = listed.length
		? await db
				.select({ id: files.id, name: files.name, mimeType: files.mimeType })
				.from(files)
				.where(and(eq(files.workspaceId, workspaceId), inArray(files.id, listed)))
		: []
	const byId = new Map(listedRows.map((row) => [row.id, row]))
	const fromMetadata = listed.flatMap((id) => {
		const row = byId.get(id)
		return row ? [row] : []
	})

	const attached = await db
		.select({ id: files.id, name: files.name, mimeType: files.mimeType })
		.from(relationships)
		.innerJoin(files, eq(files.id, relationships.targetId))
		.where(
			and(
				eq(relationships.sourceType, 'object'),
				eq(relationships.sourceId, objectId),
				eq(relationships.targetType, 'file'),
				eq(relationships.type, 'attached'),
				eq(files.workspaceId, workspaceId),
			),
		)
		// The id breaks a tie between edges written in the same instant, so the order is stable.
		.orderBy(asc(relationships.createdAt), asc(relationships.id))

	const seen = new Set<string>()
	const media: PreviewMedia[] = []
	for (const row of [...fromMetadata, ...attached]) {
		if (seen.has(row.id) || !showable(row.mimeType)) continue
		seen.add(row.id)
		media.push({ file_id: row.id, name: row.name, mime_type: row.mimeType })
		if (media.length >= PREVIEW_MEDIA_MAX) break
	}
	return media
}

/**
 * Binds the pictures to the approval fingerprint. The same file ids in the same order give the
 * same hash; a post with none keeps the hash of its text, so nothing approved before changes.
 */
export function mediaContentHash(textHash: string, media: PreviewMedia[]): string {
	if (media.length === 0) return textHash
	return createHash('sha256')
		.update(JSON.stringify([textHash, 'media', media.map((m) => m.file_id)]))
		.digest('hex')
}

/**
 * Adds `media` to the preview of a post kind and binds it into `content_hash`; every other kind
 * is returned as it is. A preview that already carries `media` is returned as it is, so calling
 * this twice never hashes twice.
 */
export async function withPreviewMedia(
	db: Database,
	workspaceId: string,
	objectId: string,
	preview: ObjectPreview,
): Promise<ObjectPreview> {
	if (preview.media) return preview
	if (!getDeliverableKind(preview.kind)?.deliverable.showsMedia) return preview
	const media = await loadPreviewMedia(db, workspaceId, objectId)
	// Instagram cannot publish text only, so a post with no picture is missing one and cannot be
	// approved. LinkedIn and Facebook posts do not need a picture.
	const needsPicture = preview.kind === 'instagram_post' && media.length === 0
	return {
		...preview,
		media,
		...(needsPicture ? { missing: [...preview.missing, PICTURE_MISSING] } : {}),
		content_hash: mediaContentHash(preview.content_hash, media),
	}
}

/**
 * The preview an approval is checked against: the text preview with its pictures. Every place
 * that records, checks or releases an approval of an object reads it through here, so they all
 * agree on one hash. Null when the object is not a previewable draft.
 */
export async function buildApprovalPreview(
	db: Database,
	object: { id: string; workspaceId: string; content: string | null; metadata: unknown },
): Promise<ObjectPreview | null> {
	const preview = buildObjectPreview(object)
	return preview ? withPreviewMedia(db, object.workspaceId, object.id, preview) : null
}
