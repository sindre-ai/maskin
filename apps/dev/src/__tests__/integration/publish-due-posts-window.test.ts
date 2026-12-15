import {
	events,
	INTEGRATION_STATUS_ACTIVE,
	heldSends,
	integrations,
	objects,
} from '@maskin/db/schema'
import type { LinkedInMcpInstanceConfig } from '@maskin/mcp/linkedin'
import { instanceSlug, registerLinkedInMcpInstance } from '@maskin/mcp/linkedin'
import { and, eq, sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
	type DuePost,
	createPostRuleCheck,
	publishSettingsSchema,
	runPublishDuePostsHandler,
} from '../../handlers/publish-due-posts'
import { encrypt } from '../../lib/crypto'
import { cancelHeldSend } from '../../lib/held-sends/cancel'
import { releaseDueSends, unregisterHeldSendSender } from '../../lib/held-sends/release'
import { registerHeldSendSenders } from '../../lib/held-sends/senders'
import { __setLinkedInClientForTests } from '../../lib/integrations/providers/linkedin-unipile/operations'
import type { LinkedInClient } from '../../lib/integrations/providers/linkedin-unipile/unipile-client'
import { setMandateRow } from '../../lib/mandates/rows'
import {
	ensureWorkspaceMember,
	insertActor,
	insertAgentGrant,
	insertObject,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn().mockResolvedValue(undefined),
}))

/**
 * A scheduled LinkedIn post and the undo window, end to end: the publisher asks the mandate rows,
 * holds a post a Do and tell row allows instead of posting it, and the sweep releases the held post
 * through the real LinkedIn sender, which marks the content object live with its link. A cancel
 * before the window ends posts nothing and leaves the post approved, and a workspace with no row
 * keeps today's send. Real Postgres, because the window, the release and the object's status are
 * all rows. LinkedIn is our own stub client, so this proves what we send, not what LinkedIn does
 * with it.
 */

const KINDS = ['linkedin_post']

beforeAll(() => {
	process.env.INTEGRATION_ENCRYPTION_KEY = 'a'.repeat(64)
	process.env.UNIPILE_BASE_URL = 'http://ignored-by-test-stub'
	process.env.UNIPILE_API_KEY = 'ignored-by-test-stub'
})

afterAll(() => {
	__setLinkedInClientForTests(null)
})

afterEach(() => {
	for (const kind of KINDS) unregisterHeldSendSender(kind)
})

const BODY =
	'Account: magnus_personal\n\n--- POST ---\nThe window held this post.\n\n--- MEDIA ---\nnone\n\n--- NOTES ---\nnot published'

function stubbedClient() {
	const publishPost = vi.fn(async (_payload: Record<string, unknown>) => ({
		status: 200,
		body: {
			object: 'PostPublished',
			post_id: 'urn:li:share:1',
			post_url: 'https://www.linkedin.com/feed/update/urn:li:share:1',
			published_at: '2026-12-15T09:00:00.000Z',
		},
		headers: {},
	}))
	__setLinkedInClientForTests(() => ({ publishPost }) as unknown as LinkedInClient)
	return publishPost
}

function today(): string {
	return new Date().toISOString().slice(0, 10)
}

async function setup() {
	const human = getTestActorId()
	const ws = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent', name: 'Publish due posts test agent' })
	await ensureWorkspaceMember(db, ws.id, agent.id)
	const [integration] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'linkedin-unipile',
			status: INTEGRATION_STATUS_ACTIVE,
			externalId: 'mock-account-id',
			credentials: encrypt(JSON.stringify({ account_id: 'mock-account-id', account_status: 'OK' })),
			actorId: human,
			createdBy: human,
		})
		.returning()
	if (!integration) throw new Error('the LinkedIn integration was not inserted')
	// Full on the LinkedIn integration, so only a mandate row can hold the post.
	await insertAgentGrant(db, {
		workspaceId: ws.id,
		integrationId: integration.id,
		actorId: agent.id,
		access: 'read_write',
	})
	const identity = {
		workspaceId: ws.id,
		actorId: human,
		integrationId: integration.id,
		unipileAccountId: 'mock-account-id',
		unipileAccSlug: 'test',
		identityType: 'personal',
		identityUrn: 'urn:li:person:test',
		identitySlug: 'personal',
		displayName: 'Test Person',
	} as LinkedInMcpInstanceConfig
	registerLinkedInMcpInstance(identity)
	const loop = await insertObject(db, ws.id, human, {
		type: 'loop',
		status: 'live',
		title: 'Content',
	})
	if (!loop) throw new Error('the flow was not inserted')
	const post = await insertObject(db, ws.id, human, {
		type: 'content',
		status: 'approved',
		title: 'A scheduled post',
		content: BODY,
		metadata: {
			flow: 'social_post',
			platform: 'linkedin',
			account: 'magnus_personal',
			content_type: 'linkedin_post',
			scheduled_date: today(),
		},
	})
	if (!post) throw new Error('the post was not inserted')
	const settings = publishSettingsSchema.parse({
		workspaceId: ws.id,
		actorId: agent.id,
		loopId: loop.id,
		accountOwners: { magnus_personal: human },
		linkedinIdentities: { magnus_personal: instanceSlug(identity) },
		timeZone: 'UTC',
	})
	return { human, ws, agent, integration, identity, loop, post, settings }
}

type Setup = Awaited<ReturnType<typeof setup>>

const heldRows = (s: Setup) => db.select().from(heldSends).where(eq(heldSends.workspaceId, s.ws.id))

async function setDoAndTellRow(s: Setup): Promise<string> {
	return setMandateRow(db, {
		workspaceId: s.ws.id,
		actorId: s.human,
		agentId: null,
		kind: 'linkedin_post',
		audience: null,
		initiator: null,
		tier: 'do_and_tell',
	})
}

async function windowPasses(id: string) {
	await db
		.update(heldSends)
		.set({ releaseAt: sql`now() - interval '1 second'` })
		.where(eq(heldSends.id, id))
}

async function objectOf(id: string) {
	const [row] = await db.select().from(objects).where(eq(objects.id, id)).limit(1)
	return row
}

describe('a scheduled LinkedIn post with a Do and tell row', () => {
	it('is held with its row, identity and text hash, and LinkedIn is not called', async () => {
		const s = await setup()
		const mandateId = await setDoAndTellRow(s)
		const publishPost = stubbedClient()

		const result = await runPublishDuePostsHandler(db, s.settings)

		expect(publishPost).not.toHaveBeenCalled()
		expect(result.counts?.in_window).toBe(1)
		expect(result.counts?.published).toBe(0)
		const rows = await heldRows(s)
		expect(rows).toHaveLength(1)
		expect(rows[0]).toMatchObject({
			kind: 'linkedin_post',
			objectId: s.post.id,
			agentId: s.agent.id,
			integrationId: s.integration.id,
			identitySlug: s.identity.identitySlug,
			mandateId,
			tier: 'do_and_tell',
			status: 'held',
		})
		expect(rows[0]?.contentHash).toMatch(/^[0-9a-f]{64}$/)
		expect((await objectOf(s.post.id))?.status).toBe('approved')
	})

	it('does not start a second window on the next run', async () => {
		const s = await setup()
		await setDoAndTellRow(s)
		stubbedClient()
		await runPublishDuePostsHandler(db, s.settings)
		const second = await runPublishDuePostsHandler(db, s.settings)
		expect(second.counts?.already_handled).toBe(1)
		expect(await heldRows(s)).toHaveLength(1)
	})

	it('releases through the sender at the end of the window and marks the post live', async () => {
		const s = await setup()
		await setDoAndTellRow(s)
		const publishPost = stubbedClient()
		await runPublishDuePostsHandler(db, s.settings)
		const [held] = await heldRows(s)
		if (!held) throw new Error('the post was not held')

		registerHeldSendSenders()
		await windowPasses(held.id)
		expect(await releaseDueSends(db)).toMatchObject({ released: 1 })

		expect(publishPost).toHaveBeenCalledTimes(1)
		const [payload] = publishPost.mock.calls[0] as [Record<string, unknown>]
		expect(String(payload.text)).toContain('The window held this post.')
		expect(String(payload.text)).not.toContain('not published')

		const live = await objectOf(s.post.id)
		expect(live?.status).toBe('live')
		expect(live?.metadata).toMatchObject({
			post_url: 'https://www.linkedin.com/feed/update/urn:li:share:1',
		})
		expect(typeof (live?.metadata as Record<string, unknown>).ship_posted_at).toBe('string')
		const [link] = await db
			.select()
			.from(events)
			.where(
				and(
					eq(events.workspaceId, s.ws.id),
					eq(events.entityId, s.post.id),
					eq(events.action, 'commented'),
				),
			)
		expect(String((link?.data as { content?: unknown } | null)?.content)).toContain(
			'Posted to LinkedIn: https://www.linkedin.com',
		)

		// Released is never sent again, even if a later run is asked about the same text.
		const duePost: DuePost = {
			id: s.post.id,
			title: s.post.title ?? null,
			content: BODY,
			metadata: (s.post.metadata ?? {}) as Record<string, unknown>,
			createdBy: s.human,
		}
		const again = createPostRuleCheck(db, s.settings)
		expect(await again(duePost, BODY, held.contentHash)).toEqual({ outcome: 'already_handled' })
	})

	it('posts nothing when a person cancels, and leaves the post approved', async () => {
		const s = await setup()
		await setDoAndTellRow(s)
		const publishPost = stubbedClient()
		await runPublishDuePostsHandler(db, s.settings)
		const [held] = await heldRows(s)
		if (!held) throw new Error('the post was not held')

		const cancelled = await cancelHeldSend(db, {
			workspaceId: s.ws.id,
			heldSendId: held.id,
			actorId: s.human,
			reason: 'wrong',
		})
		expect(cancelled.ok).toBe(true)

		registerHeldSendSenders()
		await windowPasses(held.id)
		expect(await releaseDueSends(db)).toMatchObject({ released: 0 })
		expect(publishPost).not.toHaveBeenCalled()
		expect((await objectOf(s.post.id))?.status).toBe('approved')

		// The row dropped to Ask, so the next run hands it to a person instead of holding it again.
		const next = await runPublishDuePostsHandler(db, s.settings)
		expect(publishPost).not.toHaveBeenCalled()
		expect(next.counts?.already_handled).toBe(1)
		expect((await objectOf(s.post.id))?.status).toBe('approved')
	})

	it('sends at once when the workspace has no row, as before', async () => {
		const s = await setup()
		const publishPost = stubbedClient()
		const result = await runPublishDuePostsHandler(db, s.settings)
		expect(publishPost).toHaveBeenCalledTimes(1)
		expect(result.counts?.published).toBe(1)
		expect(await heldRows(s)).toHaveLength(0)
		expect((await objectOf(s.post.id))?.status).toBe('live')
	})
})
