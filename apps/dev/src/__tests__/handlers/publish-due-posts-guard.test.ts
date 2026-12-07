import { describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/comments', () => ({ postComment: vi.fn() }))
vi.mock('../../lib/object-update', () => ({ applyObjectUpdate: vi.fn() }))
vi.mock('../../lib/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../../lib/send-gate', () => ({ decideSend: vi.fn() }))
vi.mock('../../lib/integrations/providers/linkedin-unipile/operations', () => ({
	publishLinkedInPost: vi.fn(),
}))
vi.mock('../../lib/integrations/providers/linkedin-unipile/action-log', () => ({
	LinkedInActionRefusal: class extends Error {},
	withActionLog: vi.fn(),
}))
vi.mock('@maskin/mcp/linkedin', () => ({ listLinkedInMcpInstances: () => new Map() }))

const { publishSettingsSchema, runPublishDuePosts } = await import(
	'../../handlers/publish-due-posts'
)
import type { DuePost, PublishOutcome, PublishStore } from '../../handlers/publish-due-posts'

const settings = publishSettingsSchema.parse({
	workspaceId: '11111111-1111-4111-8111-111111111111',
	actorId: '22222222-2222-4222-8222-222222222222',
	loopId: '33333333-3333-4333-8333-333333333333',
	accountOwners: { magnus_personal: '44444444-4444-4444-8444-444444444444' },
	linkedinIdentities: { magnus_personal: 'magnus' },
})

// 08:30 in Copenhagen
const NOW = new Date('2026-12-04T07:30:00Z')

const due: DuePost = {
	id: 'p1',
	title: 'A post',
	content: '--- POST ---\nHello world.\n\n--- MEDIA ---\nnone',
	metadata: {
		flow: 'social_post',
		platform: 'linkedin',
		account: 'magnus_personal',
		scheduled_date: '2026-12-04',
		post_time: '08:00',
	},
}

const ok: PublishOutcome = { ok: true, postUrl: 'https://linkedin.com/p/1', postId: '1' }

describe('publish handler: save fails after LinkedIn accepted the post', () => {
	it('does not post again on the next run inside the 60 minute guard', async () => {
		// Like the database side: the attempt is stamped when claimed, and a stamp younger than the
		// guard refuses the next claim. The post stays approved because the save below fails.
		let stamp: number | null = null
		const store: PublishStore = {
			listDue: async () => [due],
			approvedAt: async () => new Date('2026-12-01T10:00:00Z'),
			commentsSince: async () => [],
			claimAttempt: async (_id, now, guardMs) => {
				if (stamp !== null && stamp > now.getTime() - guardMs) return false
				stamp = now.getTime()
				return true
			},
			markPublished: async () => {
				throw new Error('database unavailable')
			},
			recordFailure: async () => 1,
			markHoldNoted: async () => {},
			note: async () => {},
			ensureInLoop: async () => {},
		}
		const linkedin = vi.fn(async () => ok)
		const deps = { store, mayPostNow: async () => true, linkedin }

		await expect(runPublishDuePosts({ ...deps, now: () => NOW }, settings)).rejects.toThrow(
			'database unavailable',
		)
		expect(linkedin).toHaveBeenCalledTimes(1)

		const tenMinutesLater = new Date(NOW.getTime() + 10 * 60 * 1000)
		const second = await runPublishDuePosts({ ...deps, now: () => tenMinutesLater }, settings)
		expect(linkedin).toHaveBeenCalledTimes(1)
		expect(second.counts.guarded).toBe(1)
		expect(second.counts.published).toBe(0)
	})
})
