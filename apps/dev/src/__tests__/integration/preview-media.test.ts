import { files } from '@maskin/db/schema'
import { describe, expect, it } from 'vitest'
import { withDeliveryState } from '../../lib/object-delivery'
import { buildObjectPreview } from '../../lib/object-preview'
import { PREVIEW_MEDIA_MAX, loadPreviewMedia } from '../../lib/preview-media'
import { buildFile, insertObject, insertRelationship, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * The pictures and video of a post card are read from the graph: ids in the object's
 * metadata first, then files attached to it, oldest edge first. Real Postgres, because the
 * order, the workspace check and the join are the point.
 */

async function addFile(workspaceId: string, actorId: string, overrides: Record<string, unknown>) {
	const row = buildFile({ workspaceId, createdBy: actorId, ...overrides })
	await db.insert(files).values(row as never)
	return row.id as string
}

async function attach(actorId: string, objectId: string, fileId: string, createdAt: Date) {
	await insertRelationship(db, actorId, {
		sourceType: 'object',
		sourceId: objectId,
		targetType: 'file',
		targetId: fileId,
		type: 'attached',
		createdAt,
	})
}

async function setup(metadata: Record<string, unknown> = { content_type: 'instagram_post' }) {
	const actorId = getTestActorId()
	const workspace = await insertWorkspace(db, actorId)
	const post = await insertObject(db, workspace.id, actorId, {
		type: 'content',
		content: 'A post.',
		metadata,
	})
	return { actorId, workspace, post }
}

describe('loadPreviewMedia', () => {
	it('lists attached images in the order they were attached, and leaves out PDFs', async () => {
		const { actorId, workspace, post } = await setup()
		const second = await addFile(workspace.id, actorId, {
			name: 'slide-2.png',
			mimeType: 'image/png',
		})
		const first = await addFile(workspace.id, actorId, {
			name: 'slide-1.png',
			mimeType: 'image/png',
		})
		const pdf = await addFile(workspace.id, actorId, {
			name: 'carousel.pdf',
			mimeType: 'application/pdf',
		})
		await attach(actorId, post.id, first, new Date('2026-12-01T10:00:00Z'))
		await attach(actorId, post.id, pdf, new Date('2026-12-01T10:00:01Z'))
		await attach(actorId, post.id, second, new Date('2026-12-01T10:00:02Z'))

		const media = await loadPreviewMedia(db, workspace.id, post.id)
		expect(media.map((m) => m.name)).toEqual(['slide-1.png', 'slide-2.png'])
		expect(media[0]).toEqual({ file_id: first, name: 'slide-1.png', mime_type: 'image/png' })
		// The same call again gives the same order.
		expect(await loadPreviewMedia(db, workspace.id, post.id)).toEqual(media)
	})

	it('leaves out a file of another workspace', async () => {
		const { actorId, workspace, post } = await setup()
		const other = await insertWorkspace(db, actorId)
		const foreign = await addFile(other.id, actorId, { name: 'foreign.png', mimeType: 'image/png' })
		const own = await addFile(workspace.id, actorId, { name: 'own.png', mimeType: 'image/png' })
		await attach(actorId, post.id, foreign, new Date('2026-12-01T10:00:00Z'))
		await attach(actorId, post.id, own, new Date('2026-12-01T10:00:01Z'))

		const media = await loadPreviewMedia(db, workspace.id, post.id)
		expect(media.map((m) => m.name)).toEqual(['own.png'])
	})

	it('puts the ids in metadata first and drops a file that is listed and attached', async () => {
		const { actorId, workspace } = await setup()
		const listed = await addFile(workspace.id, actorId, {
			name: 'listed.jpg',
			mimeType: 'image/jpeg',
		})
		const attachedOnly = await addFile(workspace.id, actorId, {
			name: 'attached.webp',
			mimeType: 'image/webp',
		})
		const post = await insertObject(db, workspace.id, actorId, {
			type: 'content',
			content: 'A post.',
			metadata: { content_type: 'facebook_post', attachment_file_ids: [listed, 'not-a-uuid'] },
		})
		await attach(actorId, post.id, attachedOnly, new Date('2026-12-01T10:00:00Z'))
		await attach(actorId, post.id, listed, new Date('2026-12-01T10:00:01Z'))

		const media = await loadPreviewMedia(db, workspace.id, post.id)
		expect(media.map((m) => m.name)).toEqual(['listed.jpg', 'attached.webp'])
	})

	it('shows a video and stops at the cap', async () => {
		const { actorId, workspace, post } = await setup()
		const video = await addFile(workspace.id, actorId, { name: 'clip.mp4', mimeType: 'video/mp4' })
		await attach(actorId, post.id, video, new Date('2026-12-01T09:00:00Z'))
		for (let i = 0; i < PREVIEW_MEDIA_MAX + 3; i++) {
			const id = await addFile(workspace.id, actorId, { name: `s${i}.png`, mimeType: 'image/png' })
			await attach(actorId, post.id, id, new Date(Date.UTC(2026, 11, 1, 10, 0, i)))
		}
		const media = await loadPreviewMedia(db, workspace.id, post.id)
		expect(media).toHaveLength(PREVIEW_MEDIA_MAX)
		expect(media[0]?.name).toBe('clip.mp4')
	})
})

describe('withDeliveryState media', () => {
	it('adds media to a post preview without changing its content hash', async () => {
		const { actorId, workspace, post } = await setup()
		const image = await addFile(workspace.id, actorId, { name: 'cover.png', mimeType: 'image/png' })
		const base = buildObjectPreview(post as never)
		if (!base) throw new Error('no preview')
		const before = await withDeliveryState(db, workspace.id, post.id, base)
		expect(before.media).toEqual([])

		await attach(actorId, post.id, image, new Date('2026-12-01T10:00:00Z'))
		const after = await withDeliveryState(db, workspace.id, post.id, base)
		expect(after.media?.map((m) => m.name)).toEqual(['cover.png'])
		expect(after.content_hash).toBe(base.content_hash)
	})

	it('leaves other kinds without a media key', async () => {
		const { actorId, workspace } = await setup()
		const email = await insertObject(db, workspace.id, actorId, {
			type: 'task',
			content: 'Hello',
			metadata: { kind: 'email', to: 'a@b.co', subject: 'Hi' },
		})
		const base = buildObjectPreview(email as never)
		if (!base) throw new Error('no preview')
		const shown = await withDeliveryState(db, workspace.id, email.id, base)
		expect(shown.media).toBeUndefined()
	})
})
