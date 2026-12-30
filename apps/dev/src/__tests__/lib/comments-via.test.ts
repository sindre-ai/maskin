import { describe, expect, it } from 'vitest'
import { postComment, stripViaFromCommentMetadata } from '../../lib/comments'

describe('stripViaFromCommentMetadata', () => {
	it('drops a via sent by the caller and keeps the rest', () => {
		expect(stripViaFromCommentMetadata({ via: 'chatgpt', tasks: ['a'] })).toEqual({ tasks: ['a'] })
	})

	it('leaves metadata that is not a plain object as it is', () => {
		expect(stripViaFromCommentMetadata(undefined)).toBeUndefined()
		expect(stripViaFromCommentMetadata(null)).toBeNull()
		expect(stripViaFromCommentMetadata(['via'])).toEqual(['via'])
	})
})

describe('postComment', () => {
	it('does not store a via that the caller put in the comment metadata', async () => {
		const rows: Array<{ action?: string; data?: Record<string, unknown> }> = []
		const tx = {
			insert: () => ({
				values: (v: (typeof rows)[number]) => {
					rows.push(v)
					return {
						returning: async () => [{ id: 1, actorId: 'a', createdAt: new Date(), data: v.data }],
						onConflictDoNothing: async () => undefined,
					}
				},
			}),
		}
		const db = { transaction: async (fn: (t: unknown) => unknown) => fn(tx) } as never

		await postComment(db, {
			workspaceId: 'ws',
			actorId: 'a',
			entityId: 'e',
			entityType: 'task',
			content: 'hi',
			metadata: { via: 'chatgpt', note: 'kept' },
		})

		const stored = rows.find((r) => r.action === 'commented')
		expect(stored?.data?.metadata).toEqual({ note: 'kept' })
		expect(stored?.data).not.toHaveProperty('via')
	})
})
