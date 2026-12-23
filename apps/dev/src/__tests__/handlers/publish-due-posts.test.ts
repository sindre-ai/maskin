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

const {
	extractPostText,
	findHold,
	hasNoMedia,
	mayPostWithoutAsking,
	publishSettingsSchema,
	runPublishDuePosts,
} = await import('../../handlers/publish-due-posts')
import type {
	DuePost,
	PostComment,
	PostRuleAnswer,
	PublishOutcome,
	PublishStore,
} from '../../handlers/publish-due-posts'

const WS = '11111111-1111-4111-8111-111111111111'
const ACTOR = '22222222-2222-4222-8222-222222222222'
const LOOP = '33333333-3333-4333-8333-333333333333'
const MAGNUS = '44444444-4444-4444-8444-444444444444'
const SEBASTIAN = '55555555-5555-4555-8555-555555555555'
const LEAD = '66666666-6666-4666-8666-666666666666'
// 08:30 in Copenhagen
const NOW = new Date('2026-12-04T07:30:00Z')

const settings = publishSettingsSchema.parse({
	workspaceId: WS,
	actorId: ACTOR,
	loopId: LOOP,
	accountOwners: {
		magnus_personal: MAGNUS,
		sebk_personal: SEBASTIAN,
		maskin_page: SEBASTIAN,
	},
	linkedinIdentities: { magnus_personal: 'magnus', sebk_personal: 'sebastian' },
	facebookPages: {
		maskin_page: { keyName: 'Facebook page token', pageId: '101544239' },
	},
	contentLeadActorId: LEAD,
})

const BODY =
	'Account: magnus_personal\n\n--- POST ---\nHello world.\n\nSecond line.\n\n--- MEDIA ---\nnone\n\n--- NOTES ---\nsecret notes'

function post(over: Partial<DuePost> & { meta?: Record<string, unknown> } = {}): DuePost {
	return {
		id: 'p1',
		title: 'A post',
		content: BODY,
		createdBy: MAGNUS,
		...over,
		metadata: {
			flow: 'social_post',
			platform: 'linkedin',
			account: 'magnus_personal',
			content_type: 'linkedin_post',
			scheduled_date: '2026-12-04',
			post_time: '08:00',
			...(over.meta ?? {}),
		},
	}
}

function fakeStore(posts: DuePost[], comments: PostComment[] = [], claim = true) {
	const log = {
		published: [] as Array<{ id: string; postUrl: string | null }>,
		notes: [] as Array<{ id: string; content: string; mentions?: string[] }>,
		failures: 0,
		holdNoted: [] as string[],
		linked: [] as string[],
	}
	const store: PublishStore = {
		listDue: async () => posts,
		approvedAt: async () => new Date('2026-12-01T10:00:00Z'),
		commentsSince: async () => comments,
		claimAttempt: async () => claim,
		markPosted: async () => {},
		markPublished: async (id, a) => void log.published.push({ id, postUrl: a.postUrl }),
		recordFailure: async () => ++log.failures,
		markHoldNoted: async (id) => void log.holdNoted.push(id),
		note: async (id, content, mentions) => void log.notes.push({ id, content, mentions }),
		ensureInLoop: async (id) => void log.linked.push(id),
	}
	return { store, log }
}

const ok: PublishOutcome = { ok: true, postUrl: 'https://linkedin.com/p/1', postId: '1' }
const fbOk: PublishOutcome = {
	ok: true,
	postUrl: 'https://www.facebook.com/123_456',
	postId: '123_456',
}

function run(
	store: PublishStore,
	linkedin = vi.fn(async () => ok),
	mayPost = true,
	facebook = vi.fn(async () => fbOk),
	withFacebook = true,
	decidePost = vi.fn(async (): Promise<PostRuleAnswer> => ({ outcome: 'send' as const })),
) {
	const mayPostNow = vi.fn(async () => mayPost)
	return {
		linkedin,
		facebook,
		mayPostNow,
		decidePost,
		result: runPublishDuePosts(
			{
				store,
				mayPostNow,
				decidePost,
				linkedin,
				...(withFacebook ? { facebook } : {}),
				now: () => NOW,
			},
			settings,
		),
	}
}

function facebookPost(over: Partial<DuePost> & { meta?: Record<string, unknown> } = {}): DuePost {
	const { meta: extra, ...rest } = over
	const base = post({ id: 'fb1', title: 'A Facebook post' })
	return {
		...base,
		...rest,
		metadata: {
			...base.metadata,
			platform: 'facebook',
			account: 'maskin_page',
			...(extra ?? {}),
		},
	}
}

describe('text helpers', () => {
	it('takes the text under POST and stops at the next marker', () => {
		expect(extractPostText(BODY)).toBe('Hello world.\n\nSecond line.')
		expect(
			extractPostText('--- POST ---\nText\n\n--- PLANNING NOTES (not part of the post) ---\nx'),
		).toBe('Text')
		expect(extractPostText('no marker')).toBeNull()
		expect(extractPostText('--- POST ---\n\n--- MEDIA ---\nnone')).toBeNull()
	})

	it('reads whether there is media', () => {
		expect(hasNoMedia(BODY)).toBe(true)
		expect(hasNoMedia('--- POST ---\nx\n--- MEDIA ---\nimage: cover.png')).toBe(false)
		expect(hasNoMedia('--- POST ---\nx')).toBe(true)
	})

	it('finds a hold only from the account owner', () => {
		const c = (actorId: string, content: string): PostComment => ({ actorId, content, at: NOW })
		expect(findHold([c(MAGNUS, 'Please hold this')], MAGNUS)).not.toBeNull()
		expect(findHold([c(MAGNUS, 'not yet, I want to change it')], MAGNUS)).not.toBeNull()
		expect(findHold([c(LEAD, 'hold')], MAGNUS)).toBeNull()
		expect(findHold([c(MAGNUS, 'looks great, withhold nothing')], MAGNUS)).toBeNull()
		expect(findHold([c(MAGNUS, 'hold')], undefined)).toBeNull()
	})
})

describe('runPublishDuePosts', () => {
	it('posts an approved LinkedIn post exactly as written and records the link', async () => {
		const { store, log } = fakeStore([post()])
		const { linkedin, result } = run(store)
		const r = await result
		expect(linkedin).toHaveBeenCalledWith({
			id: 'p1',
			account: 'magnus_personal',
			text: 'Hello world.\n\nSecond line.',
		})
		expect(log.published).toEqual([{ id: 'p1', postUrl: 'https://linkedin.com/p/1' }])
		expect(log.linked).toEqual(['p1'])
		expect(r.counts.published).toBe(1)
		expect(r.session).toBeNull()
	})

	it('posts an approved Facebook post through the Graph publisher and records the link', async () => {
		const { store, log } = fakeStore([facebookPost()])
		const { facebook, linkedin, mayPostNow, result } = run(store)
		const r = await result
		expect(linkedin).not.toHaveBeenCalled()
		expect(mayPostNow).toHaveBeenCalledWith('facebook')
		expect(facebook).toHaveBeenCalledWith({
			id: 'fb1',
			account: 'maskin_page',
			text: 'Hello world.\n\nSecond line.',
		})
		expect(log.published).toEqual([{ id: 'fb1', postUrl: 'https://www.facebook.com/123_456' }])
		expect(r.counts.published).toBe(1)
		expect(r.session).toBeNull()
	})

	it('never posts a Facebook account that names no page in the settings', async () => {
		const { store } = fakeStore([facebookPost({ meta: { account: 'other_page' } })])
		const { facebook, result } = run(store)
		const r = await result
		expect(facebook).not.toHaveBeenCalled()
		expect(r.session?.prompt).toContain('no Facebook page in the handler settings')
	})

	it('never posts Facebook when no publisher is wired', async () => {
		const { store } = fakeStore([facebookPost()])
		const { facebook, result } = run(store, undefined, true, undefined, false)
		const r = await result
		expect(facebook).not.toHaveBeenCalled()
		expect(r.session?.prompt).toContain('Facebook publisher is not configured')
	})

	it('hands a Facebook post over when its key is refused, and never opens a browser', async () => {
		const refused = vi.fn(
			async (): Promise<PublishOutcome> => ({
				ok: false,
				reason: 'not_allowed',
				message: 'the saved key Facebook page token could not be used',
			}),
		)
		const { store } = fakeStore([facebookPost()])
		const r = await run(store, undefined, true, refused).result
		expect(r.session?.prompt).toContain('not_allowed')
	})

	it('does not post a Facebook post when the flow is in pilot', async () => {
		const { store } = fakeStore([facebookPost()])
		const facebook = vi.fn(async () => fbOk)
		const r = await runPublishDuePosts(
			{
				store,
				mayPostNow: (platform) =>
					platform === 'facebook'
						? mayPostWithoutAsking({
								sendDecision: async () => 'send_now',
								flowStatus: async () => 'pilot',
							})
						: Promise.resolve(true),
				decidePost: async () => ({ outcome: 'send' as const }),
				linkedin: vi.fn(async () => ok),
				facebook,
				now: () => NOW,
			},
			settings,
		)
		expect(facebook).not.toHaveBeenCalled()
		expect(r.counts.to_model).toBe(1)
	})

	it('does nothing and starts no session when nothing is due', async () => {
		const { store } = fakeStore([])
		const { linkedin, result } = run(store)
		const r = await result
		expect(linkedin).not.toHaveBeenCalled()
		expect(r.session).toBeNull()
	})

	it('does not post when the owner wrote hold, and says so once', async () => {
		const hold: PostComment = {
			actorId: MAGNUS,
			content: 'hold on, wait for me',
			at: new Date('2026-12-03T10:00:00Z'),
		}
		const { store, log } = fakeStore([post()], [hold])
		const { linkedin, result } = run(store)
		const r = await result
		expect(linkedin).not.toHaveBeenCalled()
		expect(r.counts.held).toBe(1)
		expect(log.notes).toHaveLength(1)
		expect(log.holdNoted).toEqual(['p1'])

		// Already answered: no second note.
		const again = fakeStore([post({ meta: { hold_noted_for: hold.at.toISOString() } })], [hold])
		await run(again.store).result
		expect(again.log.notes).toHaveLength(0)
	})

	it('waits for post_time later today and posts when it is reached', async () => {
		const later = fakeStore([post({ meta: { post_time: '09:30' } })])
		const a = run(later.store)
		expect((await a.result).counts.not_yet).toBe(1)
		expect(a.linkedin).not.toHaveBeenCalled()

		const overdue = fakeStore([
			post({ meta: { post_time: '09:30', scheduled_date: '2026-12-03' } }),
		])
		const b = run(overdue.store)
		await b.result
		expect(b.linkedin).toHaveBeenCalledTimes(1)
	})

	it('leaves other platforms, media, needs_owner_yes and unreadable posts to the model', async () => {
		const { store } = fakeStore([
			post({ id: 'ig', meta: { platform: 'instagram' } }),
			post({ id: 'yt', meta: { platform: 'youtube', account: 'maskin_youtube' } }),
			post({ id: 'media', content: '--- POST ---\nx\n--- MEDIA ---\nimage: a.png' }),
			post({ id: 'yes', meta: { needs_owner_yes: 'Magnus confirms' } }),
			post({ id: 'bare', content: 'no marker' }),
		])
		const { linkedin, result } = run(store)
		const r = await result
		expect(linkedin).not.toHaveBeenCalled()
		expect(r.counts.to_model).toBe(5)
		for (const id of ['ig', 'yt', 'media', 'yes', 'bare'])
			expect(r.session?.prompt).toContain(`(${id})`)
	})

	it('tells the model to post a decision card on the Post by hand task and check it', async () => {
		const { store } = fakeStore([post({ meta: { platform: 'instagram' } })])
		const r = await run(store).result
		const prompt = r.session?.prompt ?? ''
		expect(prompt).toContain('Post by hand')
		expect(prompt).toContain('decision card on that Post by hand task')
		expect(prompt).toContain('Send (the only destructive one), Edit and Skip')
		expect(prompt).toContain('confirm the card is there')
	})

	it('hands everything to the model when the send setting is not Always allow', async () => {
		const { store } = fakeStore([post()])
		const { linkedin, result } = run(store, undefined, false)
		const r = await result
		expect(linkedin).not.toHaveBeenCalled()
		expect(r.session?.prompt).toContain('send setting')
	})

	it('never posts twice: a claimed attempt stops this run', async () => {
		const { store } = fakeStore([post()], [], false)
		const { linkedin, result } = run(store)
		const r = await result
		expect(linkedin).not.toHaveBeenCalled()
		expect(r.counts.guarded).toBe(1)
	})

	it('hands a failed post to the model and mentions the Content Lead on the second failure', async () => {
		const failing = vi.fn(
			async (): Promise<PublishOutcome> => ({ ok: false, reason: 'failed', message: 'boom' }),
		)
		const { store, log } = fakeStore([post()])
		const first = await run(store, failing).result
		expect(first.session?.prompt).toContain('could not post (failed): boom')
		expect(log.notes).toHaveLength(0)
		const second = await run(store, failing).result
		expect(second.counts.to_model).toBe(1)
		expect(log.notes[0]?.mentions).toEqual([LEAD])
		expect(log.published).toHaveLength(0)
	})

	it('hands over a post whose account has no connected LinkedIn identity', async () => {
		const { store } = fakeStore([post()])
		const none = vi.fn(
			async (): Promise<PublishOutcome> => ({
				ok: false,
				reason: 'not_connected',
				message: 'No identity',
			}),
		)
		const r = await run(store, none).result
		expect(r.session?.prompt).toContain('not_connected')
	})

	it('fails closed: a hold check that cannot run posts nothing and hands the post over', async () => {
		const { store, log } = fakeStore([post()])
		store.commentsSince = async () => {
			throw new Error('database timeout')
		}
		const { linkedin, result } = run(store)
		const r = await result
		expect(linkedin).not.toHaveBeenCalled()
		expect(log.published).toHaveLength(0)
		expect(r.counts.published).toBe(0)
		expect(r.session?.prompt).toContain('hold check could not run')
	})

	it('fails closed: an account with no owner in the settings is never posted by code', async () => {
		const { store } = fakeStore([post({ meta: { account: 'someone_else' } })])
		const { linkedin, result } = run(store)
		const r = await result
		expect(linkedin).not.toHaveBeenCalled()
		expect(r.session?.prompt).toContain('no owner in the handler settings')
	})

	it('fails closed: a send setting that cannot be read posts nothing', async () => {
		const { store } = fakeStore([post()])
		const linkedin = vi.fn(async () => ok)
		const r = await runPublishDuePosts(
			{
				store,
				mayPostNow: async () => {
					throw new Error('settings unavailable')
				},
				decidePost: async () => ({ outcome: 'send' as const }),
				linkedin,
				now: () => NOW,
			},
			settings,
		)
		expect(linkedin).not.toHaveBeenCalled()
		expect(r.session?.prompt).toContain('could not be read')
	})

	it('fails closed: a flow in pilot posts nothing and hands the post to the model', async () => {
		const { store } = fakeStore([post()])
		const linkedin = vi.fn(async () => ok)
		const r = await runPublishDuePosts(
			{
				store,
				mayPostNow: () =>
					mayPostWithoutAsking({
						sendDecision: async () => 'send_now',
						flowStatus: async () => 'pilot',
					}),
				decidePost: async () => ({ outcome: 'send' as const }),
				linkedin,
				now: () => NOW,
			},
			settings,
		)
		expect(linkedin).not.toHaveBeenCalled()
		expect(r.counts.to_model).toBe(1)
	})

	it('fails closed: a flow that cannot be read posts nothing', async () => {
		const { store } = fakeStore([post()])
		const linkedin = vi.fn(async () => ok)
		const r = await runPublishDuePosts(
			{
				store,
				mayPostNow: () =>
					mayPostWithoutAsking({
						sendDecision: async () => 'send_now',
						flowStatus: async () => {
							throw new Error('database unavailable')
						},
					}),
				decidePost: async () => ({ outcome: 'send' as const }),
				linkedin,
				now: () => NOW,
			},
			settings,
		)
		expect(linkedin).not.toHaveBeenCalled()
		expect(r.session?.prompt).toContain('could not be read')
	})

	it('posts when the setting is Always allow and the flow is live', async () => {
		const { store } = fakeStore([post()])
		const linkedin = vi.fn(async () => ok)
		await runPublishDuePosts(
			{
				store,
				mayPostNow: () =>
					mayPostWithoutAsking({
						sendDecision: async () => 'send_now',
						flowStatus: async () => 'live',
					}),
				decidePost: async () => ({ outcome: 'send' as const }),
				linkedin,
				now: () => NOW,
			},
			settings,
		)
		expect(linkedin).toHaveBeenCalledTimes(1)
	})

	it('a missing flow throws, and a setting that is not Always allow never reads the flow', async () => {
		const flowStatus = vi.fn(async () => null as string | null)
		await expect(
			mayPostWithoutAsking({ sendDecision: async () => 'send_now', flowStatus }),
		).rejects.toThrow('not found')
		flowStatus.mockClear()
		expect(
			await mayPostWithoutAsking({ sendDecision: async () => 'needs_approval', flowStatus }),
		).toBe(false)
		expect(flowStatus).not.toHaveBeenCalled()
	})
})

describe('runPublishDuePosts and the mandate rows', () => {
	it('holds a post a Do and tell row allows instead of posting it', async () => {
		const { store, log } = fakeStore([post()])
		const decidePost = vi.fn(async (): Promise<PostRuleAnswer> => ({ outcome: 'window' as const }))
		const { linkedin, result } = run(store, undefined, true, undefined, undefined, decidePost)
		const r = await result
		expect(linkedin).not.toHaveBeenCalled()
		expect(log.published).toHaveLength(0)
		expect(r.counts.in_window).toBe(1)
		expect(r.counts.published).toBe(0)
		expect(r.session).toBeNull()
	})

	it('asks the rules for the kind with the text under POST and its preview hash', async () => {
		const { store } = fakeStore([post()])
		const decidePost = vi.fn(async (): Promise<PostRuleAnswer> => ({ outcome: 'send' as const }))
		await run(store, undefined, true, undefined, undefined, decidePost).result
		expect(decidePost).toHaveBeenCalledTimes(1)
		const [askedPost, text, hash] = decidePost.mock.calls[0] as unknown as [DuePost, string, string]
		expect(askedPost.id).toBe('p1')
		expect(text).toBe('Hello world.\n\nSecond line.')
		expect(hash).toMatch(/^[0-9a-f]{64}$/)
	})

	it('sends at once when no row applies and the level is Full', async () => {
		const { store } = fakeStore([post()])
		const { linkedin, result } = run(store)
		await result
		expect(linkedin).toHaveBeenCalledTimes(1)
	})

	it('hands a post the rows ask a person about to the model, with the rule wording', async () => {
		const { store } = fakeStore([post()])
		const decidePost = vi.fn(
			async (): Promise<PostRuleAnswer> => ({
				outcome: 'ask' as const,
				message: 'Not sent. A person approves LinkedIn posts for this agent.',
			}),
		)
		const { linkedin, result } = run(store, undefined, true, undefined, undefined, decidePost)
		const r = await result
		expect(linkedin).not.toHaveBeenCalled()
		expect(r.counts.to_model).toBe(1)
		expect(r.session?.prompt).toContain('A person approves LinkedIn posts for this agent.')
	})

	it('does not send or hold again a text that already has a window', async () => {
		const { store } = fakeStore([post()])
		const decidePost = vi.fn(
			async (): Promise<PostRuleAnswer> => ({ outcome: 'already_handled' as const }),
		)
		const { linkedin, result } = run(store, undefined, true, undefined, undefined, decidePost)
		const r = await result
		expect(linkedin).not.toHaveBeenCalled()
		expect(r.counts.already_handled).toBe(1)
		expect(r.counts.in_window).toBe(0)
	})

	it('fails closed when the rules cannot be read', async () => {
		const { store } = fakeStore([post()])
		const decidePost = vi.fn(async (): Promise<PostRuleAnswer> => {
			throw new Error('mandates unavailable')
		})
		const { linkedin, result } = run(store, undefined, true, undefined, undefined, decidePost)
		const r = await result
		expect(linkedin).not.toHaveBeenCalled()
		expect(r.session?.prompt).toContain('mandates unavailable')
	})

	it('asks a person when the post has no readable preview, since no check can bind to it', async () => {
		const noPreview = post({ meta: { content_type: undefined } })
		const { store } = fakeStore([noPreview])
		const { linkedin, result } = run(store)
		const r = await result
		expect(linkedin).not.toHaveBeenCalled()
		expect(r.session?.prompt).toContain('no readable preview')
	})
})
