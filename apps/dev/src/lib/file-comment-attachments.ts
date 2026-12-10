import type { Database } from '@maskin/db'
import { files, objects } from '@maskin/db/schema'
import type { FileCommentAttachments, FileCommentAttachmentsInput } from '@maskin/shared'
import { and, eq, inArray } from 'drizzle-orm'

// A file comment stores the ids of what the reviewer attached. Names, types, sizes and titles are
// read from the workspace here, so they are never stale, and anything deleted since is left out
// instead of failing the read.

type Stored = FileCommentAttachmentsInput | null | undefined

/** The attachments of each comment, filled in from the workspace, in the same order as `stored`. */
export async function hydrateAttachments(
	db: Database,
	workspaceId: string,
	stored: Stored[],
): Promise<(FileCommentAttachments | null)[]> {
	const fileIds = [...new Set(stored.flatMap((a) => a?.files.map((f) => f.fileId) ?? []))]
	const refIds = [...new Set(stored.flatMap((a) => a?.refs.map((r) => r.id) ?? []))]

	const fileRows =
		fileIds.length > 0
			? await db
					.select({
						id: files.id,
						name: files.name,
						mimeType: files.mimeType,
						sizeBytes: files.sizeBytes,
					})
					.from(files)
					.where(and(eq(files.workspaceId, workspaceId), inArray(files.id, fileIds)))
			: []
	const refRows =
		refIds.length > 0
			? await db
					.select({ id: objects.id, title: objects.title, type: objects.type })
					.from(objects)
					.where(and(eq(objects.workspaceId, workspaceId), inArray(objects.id, refIds)))
			: []
	const fileById = new Map(fileRows.map((f) => [f.id, f]))
	const refById = new Map(refRows.map((r) => [r.id, r]))

	return stored.map((a) => {
		if (!a) return null
		const hydrated: FileCommentAttachments = {
			files: a.files.flatMap(({ fileId }) => {
				const f = fileById.get(fileId)
				return f ? [{ fileId, name: f.name, mimeType: f.mimeType, sizeBytes: f.sizeBytes }] : []
			}),
			refs: a.refs.flatMap(({ id }) => {
				const r = refById.get(id)
				return r ? [{ id, title: r.title?.trim() || 'Untitled', type: r.type }] : []
			}),
		}
		return hydrated.files.length === 0 && hydrated.refs.length === 0 ? null : hydrated
	})
}
