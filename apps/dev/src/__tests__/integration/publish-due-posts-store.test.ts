import { events } from '@maskin/db/schema'
import { publishSettingsSchema } from '@maskin/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { createPublishStore } from '../../handlers/publish-due-posts'
import { insertActor, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

// The handler's other tests use a fake store, so a broken query never showed. This runs the real
// one. The hold check failed on 8 Dec 2026 because a Date was written straight into the SQL.
describe('publish store hold check queries', () => {
	let workspaceId: string
	let ownerId: string
	let postId: string
	let store: ReturnType<typeof createPublishStore>

	beforeEach(async () => {
		const humanId = getTestActorId()
		workspaceId = (await insertWorkspace(db, humanId)).id
		ownerId = (
			await insertActor(db, {
				type: 'agent',
				name: 'Owner',
				email: null,
				apiKey: `ank_pub_${Date.now()}_${Math.random()}`,
			})
		).id
		postId = (await insertObject(db, workspaceId, ownerId, { type: 'content', status: 'approved' }))
			.id
		store = createPublishStore(
			db,
			publishSettingsSchema.parse({
				workspaceId,
				actorId: ownerId,
				loopId: '33333333-3333-4333-8333-333333333333',
				accountOwners: { maskin_page: ownerId },
				linkedinIdentities: {},
				contentLeadActorId: ownerId,
			}),
		)
	})

	async function event(action: string, data: Record<string, unknown>, createdAt: Date) {
		await db.insert(events).values({
			workspaceId,
			actorId: ownerId,
			action,
			entityType: 'object',
			entityId: postId,
			data,
			createdAt,
		})
	}

	it('reads approval time and returns only comments from approval onwards', async () => {
		await event('commented', { content: 'before approval' }, new Date('2026-12-01T09:00:00Z'))
		await event(
			'status_changed',
			{ changes: [{ field: 'status', old: 'draft', new: 'approved' }] },
			new Date('2026-12-01T10:00:00Z'),
		)
		await event('commented', { content: 'hold this' }, new Date('2026-12-02T10:00:00Z'))

		const approved = await store.approvedAt(postId)
		expect(approved?.toISOString()).toBe('2026-12-01T10:00:00.000Z')

		const since = await store.commentsSince(postId, approved)
		expect(since.map((c) => c.content)).toEqual(['hold this'])

		const all = await store.commentsSince(postId, null)
		expect(all.map((c) => c.content)).toEqual(['before approval', 'hold this'])
	})
})
