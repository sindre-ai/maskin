import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events, conversationParticipants, messages, workspaceMembers } from '@maskin/db/schema'
import type { MessageLinkPreview } from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { noPreview } from '../../lib/link-preview/build-preview'
import { linkPreviewLimiter, saveLinkPreviews } from '../../lib/link-preview/save-previews'
import { insertActor, insertConversation, insertWorkspace } from '../factories'
import { db } from './global-setup'

const { default: conversationsRoutes } = await import('../../routes/conversations')

/**
 * What the server saves on a message once it has read the pages the message names, and how the
 * sender takes a preview away. Real Postgres: "saved on the message" and "an event for the readers"
 * are reads of the tables. The page reading itself is covered in lib/link-preview.
 */

const storage = {} as StorageProvider
const readyPreview = (url: string): MessageLinkPreview => ({
	url,
	status: 'ready',
	title: `Title of ${url}`,
	description: 'About it',
	site_name: 'example.com',
	image_url: null,
	icon_url: null,
})

async function setup() {
	const alice = await insertActor(db, { type: 'human', name: 'Alice' })
	const bob = await insertActor(db, { type: 'human', name: 'Bob' })
	const workspace = await insertWorkspace(db, alice.id)
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: workspace.id, actorId: bob.id, role: 'member' })
	const conversation = await insertConversation(db, workspace.id, alice.id)
	await db
		.insert(conversationParticipants)
		.values([alice.id, bob.id].map((actorId) => ({ conversationId: conversation.id, actorId })))
	return { alice, bob, workspace, conversation }
}
type World = Awaited<ReturnType<typeof setup>>

async function say(w: World, actorId: string, content: string, metadata: unknown = null) {
	const [row] = await db
		.insert(messages)
		.values({ conversationId: w.conversation.id, actorId, content, metadata: metadata as never })
		.returning()
	if (!row) throw new Error('message was not inserted')
	return row
}

const previewsOf = async (messageId: number) => {
	const [row] = await db.select().from(messages).where(eq(messages.id, messageId))
	return (row?.metadata as { link_previews?: MessageLinkPreview[] } | null)?.link_previews
}

const updatedEvents = async (w: World, messageId: number) =>
	(
		await db
			.select()
			.from(events)
			.where(
				and(
					eq(events.workspaceId, w.workspace.id),
					eq(events.action, 'message_updated'),
					eq(events.entityId, w.conversation.id),
				),
			)
	).filter((e) => (e.data as { message_id?: number } | null)?.message_id === messageId)

const save = (
	w: World,
	m: { id: number; actorId: string; content: string },
	build = vi.fn(async (a: string) => readyPreview(a)),
) =>
	saveLinkPreviews(
		db,
		storage,
		{
			workspaceId: w.workspace.id,
			conversationId: w.conversation.id,
			messageId: m.id,
			actorId: m.actorId,
			content: m.content,
		},
		{ build },
	).then(() => build)

beforeEach(() => linkPreviewLimiter.reset())

describe('saving link previews on a message', () => {
	it('saves one preview per address on its own line, keeps the rest of the metadata and tells readers', async () => {
		const w = await setup()
		const content = 'Look\nhttps://example.com/a\nand also https://example.com/inline'
		const m = await say(w, w.alice.id, content, { mentions: [w.bob.id] })
		await save(w, m)

		expect(await previewsOf(m.id)).toEqual([readyPreview('https://example.com/a')])
		const [row] = await db.select().from(messages).where(eq(messages.id, m.id))
		expect((row?.metadata as { mentions: string[] }).mentions).toEqual([w.bob.id])
		expect(await updatedEvents(w, m.id)).toHaveLength(1)
	})

	it('reads at most 3 addresses of a message', async () => {
		const w = await setup()
		const content = [1, 2, 3, 4, 5].map((n) => `https://example.com/${n}`).join('\n')
		const m = await say(w, w.alice.id, content)
		const build = await save(w, m)

		expect(build).toHaveBeenCalledTimes(3)
		expect((await previewsOf(m.id))?.map((p) => p.url)).toEqual([
			'https://example.com/1',
			'https://example.com/2',
			'https://example.com/3',
		])
	})

	it('does nothing for a message with no address on a line of its own', async () => {
		const w = await setup()
		const m = await say(w, w.alice.id, 'see https://example.com/a inline')
		const build = await save(w, m)

		expect(build).not.toHaveBeenCalled()
		expect(await previewsOf(m.id)).toBeUndefined()
		expect(await updatedEvents(w, m.id)).toHaveLength(0)
	})

	it('saves none, without reading the page, once a sender is over the limit', async () => {
		const w = await setup()
		for (let i = 0; i < 30; i++) linkPreviewLimiter.hit(w.alice.id)
		const m = await say(w, w.alice.id, 'https://example.com/a')
		const build = await save(w, m)

		expect(build).not.toHaveBeenCalled()
		expect(await previewsOf(m.id)).toEqual([noPreview('https://example.com/a')])
		// Another sender is not held back by it.
		const other = await say(w, w.bob.id, 'https://example.com/b')
		await save(w, other)
		expect((await previewsOf(other.id))?.[0]?.status).toBe('ready')
	})

	it('leaves a deleted message alone and never throws', async () => {
		const w = await setup()
		const m = await say(w, w.alice.id, 'https://example.com/a')
		await db.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, m.id))
		await save(w, m)
		expect(await previewsOf(m.id)).toBeUndefined()

		const boom = vi.fn(async () => {
			throw new Error('page reader crashed')
		})
		const live = await say(w, w.alice.id, 'https://example.com/a')
		await expect(save(w, live, boom)).resolves.toBeDefined()
	})
})

function appAs(actorId: string) {
	const app = new OpenAPIHono<{
		Variables: {
			db: Database
			actorId: string
			actorType: string
			sessionManager: unknown
			storageProvider: unknown
		}
	}>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('actorType', 'human')
		c.set('sessionManager', {})
		c.set('storageProvider', storage)
		await next()
	})
	app.route('/api/conversations', conversationsRoutes as never)
	return app
}

const call = (w: World, as: string, method: string, path: string, body?: unknown) =>
	appAs(as).request(`/api/conversations/${w.conversation.id}${path}`, {
		method,
		headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': w.workspace.id },
		body: body === undefined ? undefined : JSON.stringify(body),
	})

describe('removing a link preview', () => {
	const URL_A = 'https://example.com/a'
	async function withPreview() {
		const w = await setup()
		const m = await say(w, w.alice.id, URL_A, {
			link_previews: [readyPreview(URL_A), noPreview('https://example.com/none')],
		})
		return { w, m }
	}

	it('lets the sender remove it and put it back, keeping what was saved, and tells readers', async () => {
		const { w, m } = await withPreview()

		const removed = await call(w, w.alice.id, 'PATCH', `/messages/${m.id}/link-previews`, {
			url: URL_A,
			status: 'removed',
		})
		expect(removed.status).toBe(200)
		expect((await previewsOf(m.id))?.[0]).toEqual({ ...readyPreview(URL_A), status: 'removed' })
		expect(await updatedEvents(w, m.id)).toHaveLength(1)

		const back = await call(w, w.alice.id, 'PATCH', `/messages/${m.id}/link-previews`, {
			url: URL_A,
			status: 'ready',
		})
		expect(back.status).toBe(200)
		expect((await previewsOf(m.id))?.[0]).toEqual(readyPreview(URL_A))
	})

	it('puts a preview that had nothing to show back as none, not as an empty card', async () => {
		const { w, m } = await withPreview()
		const none = 'https://example.com/none'
		await call(w, w.alice.id, 'PATCH', `/messages/${m.id}/link-previews`, {
			url: none,
			status: 'removed',
		})
		await call(w, w.alice.id, 'PATCH', `/messages/${m.id}/link-previews`, {
			url: none,
			status: 'ready',
		})
		expect((await previewsOf(m.id))?.[1]?.status).toBe('none')
	})

	it('refuses anyone but the sender, and leaves the preview as it was', async () => {
		const { w, m } = await withPreview()
		const res = await call(w, w.bob.id, 'PATCH', `/messages/${m.id}/link-previews`, {
			url: URL_A,
			status: 'removed',
		})
		expect(res.status).toBe(403)
		expect((await previewsOf(m.id))?.[0]?.status).toBe('ready')
		expect(await updatedEvents(w, m.id)).toHaveLength(0)
	})

	it('answers 404 for an address the message has no preview for, and for a message with none', async () => {
		const { w, m } = await withPreview()
		const wrongUrl = await call(w, w.alice.id, 'PATCH', `/messages/${m.id}/link-previews`, {
			url: 'https://example.com/other',
			status: 'removed',
		})
		expect(wrongUrl.status).toBe(404)
		const plain = await say(w, w.alice.id, 'no links here')
		const noPreviews = await call(w, w.alice.id, 'PATCH', `/messages/${plain.id}/link-previews`, {
			url: URL_A,
			status: 'removed',
		})
		expect(noPreviews.status).toBe(404)
	})
})

describe('posting a message', () => {
	it('drops link_previews a client sends, so a preview can only come from the server', async () => {
		const w = await setup()
		const res = await call(w, w.alice.id, 'POST', '/messages', {
			content: 'hello',
			metadata: { link_previews: [readyPreview('https://evil.example/fake')] },
		})
		expect(res.status).toBe(201)
		const { id } = (await res.json()) as { id: number }
		expect(await previewsOf(id)).toBeUndefined()
	})
})
