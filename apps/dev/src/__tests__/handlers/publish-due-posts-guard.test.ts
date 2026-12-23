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
	createdBy: '44444444-4444-4444-8444-444444444444',
	metadata: {
		flow: 'social_post',
		platform: 'linkedin',
		account: 'magnus_personal',
		content_type: 'linkedin_post',
		scheduled_date: '2026-12-04',
		post_time: '08:00',
	},
}

const ok: PublishOutcome = { ok: true, postUrl: 'https://linkedin.com/p/1', postId: '1' }

describe('publish handler: save fails after LinkedIn accepted the post', () => {
	// Like the database side: the attempt stamp expires after the guard, the posted stamp never does.
	function failingSaveStore(opts: { postedStampSaves: boolean }) {
		const meta: Record<string, unknown> = { ...due.metadata }
		const attempts = new Map<string, number>()
		const store: PublishStore = {
			listDue: async () => [{ ...due, metadata: { ...meta } }],
			approvedAt: async () => new Date('2026-12-01T10:00:00Z'),
			commentsSince: async () => [],
			claimAttempt: async (id, now, guardMs) => {
				const last = attempts.get(id)
				if (last !== undefined && last > now.getTime() - guardMs) return false
				attempts.set(id, now.getTime())
				return true
			},
			markPosted: async (_id, a) => {
				if (!opts.postedStampSaves) throw new Error('database unavailable')
				meta.ship_posted_at = a.now.toISOString()
			},
			markPublished: async () => {
				throw new Error('database unavailable')
			},
			recordFailure: async () => 1,
			markHoldNoted: async () => {},
			note: async () => {},
			ensureInLoop: async () => {},
		}
		return store
	}

	it('does not post again on a later run, even after the 60 minute guard has run out', async () => {
		const store = failingSaveStore({ postedStampSaves: true })
		const linkedin = vi.fn(async () => ok)
		const deps = {
			store,
			mayPostNow: async () => true,
			decidePost: async () => ({ outcome: 'send' as const }),
			linkedin,
		}

		const first = await runPublishDuePosts({ ...deps, now: () => NOW }, settings)
		expect(linkedin).toHaveBeenCalledTimes(1)
		expect(first.counts).toMatchObject({ published: 0, save_failed: 1, to_model: 1 })
		expect(first.session?.prompt).toContain('never post it again')

		const threeHoursLater = new Date(NOW.getTime() + 3 * 60 * 60 * 1000)
		const second = await runPublishDuePosts({ ...deps, now: () => threeHoursLater }, settings)
		expect(linkedin).toHaveBeenCalledTimes(1)
		expect(second.counts).toMatchObject({ published: 0, to_model: 1 })
		expect(second.session?.prompt).toContain('already posted to LinkedIn')
	})

	it('still does not post again inside the 60 minute guard when even the posted stamp fails', async () => {
		const store = failingSaveStore({ postedStampSaves: false })
		const linkedin = vi.fn(async () => ok)
		const deps = {
			store,
			mayPostNow: async () => true,
			decidePost: async () => ({ outcome: 'send' as const }),
			linkedin,
		}

		await runPublishDuePosts({ ...deps, now: () => NOW }, settings)
		const tenMinutesLater = new Date(NOW.getTime() + 10 * 60 * 1000)
		const second = await runPublishDuePosts({ ...deps, now: () => tenMinutesLater }, settings)

		expect(linkedin).toHaveBeenCalledTimes(1)
		expect(second.counts.guarded).toBe(1)
	})

	it('keeps going with the other posts when one save fails', async () => {
		const store = failingSaveStore({ postedStampSaves: true })
		const second: DuePost = { ...due, id: 'p2' }
		store.listDue = async () => [due, second]
		store.markPublished = async (id) => {
			if (id === 'p1') throw new Error('database unavailable')
		}
		const linkedin = vi.fn(async () => ok)

		const result = await runPublishDuePosts(
			{
				store,
				mayPostNow: async () => true,
				decidePost: async () => ({ outcome: 'send' as const }),
				linkedin,
				now: () => NOW,
			},
			settings,
		)

		expect(linkedin).toHaveBeenCalledTimes(2)
		expect(result.counts).toMatchObject({ published: 1, save_failed: 1 })
	})
})
