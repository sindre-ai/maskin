import type { Database } from '@maskin/db'
import { files, objects, relationships } from '@maskin/db/schema'
import type { ObjectPreview, PreviewMedia } from '@maskin/shared'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { readAttachmentIds } from './email-attachments'
import { getDeliverableKind } from './object-preview'

/**
 * The pictures and video of a post, for the post card. Display only: read where a preview is
 * served (`withDeliveryState`), never part of `content_hash`, so swapping a file after an
 * approval does not withdraw it.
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

/** Adds `media` to the preview of a post kind; every other kind is returned as it is. */
export async function withPreviewMedia(
	db: Database,
	workspaceId: string,
	objectId: string,
	preview: ObjectPreview,
): Promise<ObjectPreview> {
	if (!getDeliverableKind(preview.kind)?.deliverable.showsMedia) return preview
	return { ...preview, media: await loadPreviewMedia(db, workspaceId, objectId) }
}
