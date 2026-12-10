import { randomUUID } from 'node:crypto'
import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	events,
	conversationParticipants,
	conversations,
	fileComments,
	files,
	messages,
	relationships,
	workspaceMembers,
} from '@maskin/db/schema'
import type { PgNotifyBridge } from '@maskin/realtime'
import { and, eq } from 'drizzle-orm'
import { vi } from 'vitest'
import { createApiError, formatZodError } from '../../lib/errors'
import { resetRoundLimiterForTests } from '../../lib/file-comment-round-limiter'
import { directPairKey } from '../../services/direct-chat'
import {
	ensureWorkspaceMember,
	insertActor,
	insertConversation,
	insertObject,
	insertWorkspace,
} from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

// Waking the chat agent is the responder's job and has its own tests; here it is only observed.
const evaluateAndRespond = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
vi.mock('../../services/conversation-responder', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/conversation-responder')>()),
	evaluateAndRespond,
}))

const { default: fileCommentsRoutes } = await import('../../routes/file-comments')

type Env = {
	Variables: {
		db: Database
		actorId: string
		notifyBridge: PgNotifyBridge
		sessionManager: unknown
	}
}

function createApp(actorId: string) {
	const app = new OpenAPIHono<Env>({
		defaultHook: (result, c) => {
			if (!result.success) {
				return c.json(
					createApiError(
						'VALIDATION_ERROR',
						'Request validation failed',
						formatZodError(result.error),
					),
					400,
				)
			}
			return undefined
		},
	})
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('notifyBridge', {} as PgNotifyBridge)
		c.set('sessionManager', { createSession: vi.fn() })
		await next()
	})
	app.route('/api/files', fileCommentsRoutes)
	return app
}

async function insertFile(
	workspaceId: string,
	actorId: string,
	overrides?: {
		name?: string
		annotations?: unknown[]
	},
) {
	const [file] = await db
		.insert(files)
		.values({
			workspaceId,
			name: overrides?.name ?? `deck-${randomUUID()}.html`,
			mimeType: 'text/html',
			sizeBytes: 100,
			storageKey: `test/${randomUUID()}`,
			createdBy: actorId,
			// biome-ignore lint/suspicious/noExplicitAny: test factory
			annotations: (overrides?.annotations ?? []) as any,
		})
		.returning()
	if (!file) throw new Error('file insert failed')
	return file
}

async function attachFileToObject(fileId: string, objectId: string, actorId: string) {
	await db.insert(relationships).values({
		sourceType: 'object',
		sourceId: objectId,
		targetType: 'file',
		targetId: fileId,
		type: 'attached',
		createdBy: actorId,
	})
}

async function createDraft(
	app: ReturnType<typeof createApp>,
	fileId: string,
	body: {
		body: string
		positionDoc?: { x: number; y: number }
		page?: number
		parentId?: string
	},
) {
	const res = await app.request(
		jsonRequest('POST', `/api/files/${fileId}/comments`, {
			body: body.body,
			positionDoc: body.positionDoc ?? { x: 0.25, y: 0.5 },
			page: body.page,
			parentId: body.parentId,
		}),
	)
	expect(res.status).toBe(201)
	return (await res.json()) as { id: string; roundId: string | null }
}

describe('File Comments Integration — CRUD basics', () => {
	let actorId: string
	let workspaceId: string
	let fileId: string

	beforeEach(async () => {
		resetRoundLimiterForTests()
		actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		workspaceId = ws.id
		const f = await insertFile(workspaceId, actorId)
		fileId = f.id
	})

	it('POST creates a draft with roundId=null and returns the persisted row', async () => {
		const app = createApp(actorId)
		const draft = await createDraft(app, fileId, { body: 'first thoughts' })
		expect(draft.roundId).toBeNull()

		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, draft.id))
		expect(row?.body).toBe('first thoughts')
		expect(row?.fileId).toBe(fileId)
		expect(row?.authorId).toBe(actorId)
	})

	it('PATCH updates body, resolvedAt, and resolvedBy', async () => {
		const app = createApp(actorId)
		const draft = await createDraft(app, fileId, { body: 'v1' })

		const bodyRes = await app.request(
			jsonRequest('PATCH', `/api/files/${fileId}/comments/${draft.id}`, { body: 'v2' }),
		)
		expect(bodyRes.status).toBe(200)
		const bodyJson = (await bodyRes.json()) as { body: string; updatedAt: string }
		expect(bodyJson.body).toBe('v2')

		const resolveRes = await app.request(
			jsonRequest('PATCH', `/api/files/${fileId}/comments/${draft.id}`, { resolved: true }),
		)
		expect(resolveRes.status).toBe(200)
		const resolveJson = (await resolveRes.json()) as {
			resolvedAt: string | null
			resolvedBy: string | null
		}
		expect(resolveJson.resolvedAt).not.toBeNull()
		expect(resolveJson.resolvedBy).toBe(actorId)

		const reopen = await app.request(
			jsonRequest('PATCH', `/api/files/${fileId}/comments/${draft.id}`, { resolved: false }),
		)
		expect(reopen.status).toBe(200)
		const reopenJson = (await reopen.json()) as { resolvedAt: string | null }
		expect(reopenJson.resolvedAt).toBeNull()
	})
})

describe('File Comments Integration — round-send transactional write', () => {
	let actorId: string
	let workspaceId: string
	let fileId: string
	let targetObjectId: string

	beforeEach(async () => {
		resetRoundLimiterForTests()
		actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		workspaceId = ws.id
		const f = await insertFile(workspaceId, actorId, { name: 'v1.deck.html' })
		fileId = f.id
		const obj = await insertObject(db, workspaceId, actorId, { type: 'bet', driver: actorId })
		targetObjectId = obj.id
		await attachFileToObject(fileId, targetObjectId, actorId)
	})

	async function sendRound(
		app: ReturnType<typeof createApp>,
		payload: { roundId: string; targetObjectId: string; commentIds: string[] },
	) {
		return app.request(jsonRequest('POST', `/api/files/${fileId}/comments/rounds`, payload))
	}

	it('sets roundId on every listed row AND writes exactly ONE rollup event', async () => {
		const app = createApp(actorId)
		const drafts = await Promise.all([
			createDraft(app, fileId, { body: 'header cut off on mobile' }),
			createDraft(app, fileId, { body: 'CTA copy is too long' }),
			createDraft(app, fileId, { body: 'hero image is blurry' }),
		])

		const roundId = randomUUID()
		const res = await sendRound(app, {
			roundId,
			targetObjectId,
			commentIds: drafts.map((d) => d.id),
		})
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			roundId: string
			count: number
			rollupEventId: number
		}
		expect(body.roundId).toBe(roundId)
		expect(body.count).toBe(3)

		const rows = await db
			.select()
			.from(fileComments)
			.where(and(eq(fileComments.fileId, fileId), eq(fileComments.roundId, roundId)))
		expect(rows).toHaveLength(3)

		const rollupEvents = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, targetObjectId), eq(events.action, 'commented')))
		expect(rollupEvents).toHaveLength(1)
		const rollup = rollupEvents[0]
		expect(rollup?.id).toBe(body.rollupEventId)
		// biome-ignore lint/suspicious/noExplicitAny: event data is jsonb
		const data = rollup?.data as any
		expect(data.content).toBe('3 new comments on v1.deck.html — open review round')
		expect(data.mentions).toEqual([actorId])
		expect(data.attention).toBe(4)
		expect(data.metadata.file_comments_round).toEqual({
			fileId,
			roundId,
			count: 3,
		})
	})

	it('uses attention=3 when the round carries fewer than three comments', async () => {
		const app = createApp(actorId)
		const draft = await createDraft(app, fileId, { body: 'single note' })
		const res = await sendRound(app, {
			roundId: randomUUID(),
			targetObjectId,
			commentIds: [draft.id],
		})
		expect(res.status).toBe(200)
		const [rollup] = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, targetObjectId), eq(events.action, 'commented')))
		// biome-ignore lint/suspicious/noExplicitAny: event data is jsonb
		expect((rollup?.data as any)?.attention).toBe(3)
	})

	it('retrying the same roundId is a no-op — no duplicate event, no second slot burnt', async () => {
		const app = createApp(actorId)
		const draft = await createDraft(app, fileId, { body: 'x' })
		const roundId = randomUUID()

		const first = await sendRound(app, { roundId, targetObjectId, commentIds: [draft.id] })
		expect(first.status).toBe(200)
		const firstBody = (await first.json()) as { rollupEventId: number }

		const second = await sendRound(app, { roundId, targetObjectId, commentIds: [draft.id] })
		expect(second.status).toBe(200)
		const secondBody = (await second.json()) as { rollupEventId: number }
		expect(secondBody.rollupEventId).toBe(firstBody.rollupEventId)

		const rollupEvents = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, targetObjectId), eq(events.action, 'commented')))
		expect(rollupEvents).toHaveLength(1)
	})

	it('returns 429 after 10 successful rounds within 60s from the same actor', async () => {
		const app = createApp(actorId)
		// Ten distinct drafts + ten roundIds.
		const drafts = await Promise.all(
			Array.from({ length: 11 }, () => createDraft(app, fileId, { body: 'x' })),
		)
		let lastStatus = 0
		for (let i = 0; i < 10; i++) {
			const draft = drafts[i]
			if (!draft) throw new Error('expected draft')
			const res = await sendRound(app, {
				roundId: randomUUID(),
				targetObjectId,
				commentIds: [draft.id],
			})
			lastStatus = res.status
		}
		expect(lastStatus).toBe(200)
		const eleventhDraft = drafts[10]
		if (!eleventhDraft) throw new Error('expected 11th draft')
		const eleventh = await sendRound(app, {
			roundId: randomUUID(),
			targetObjectId,
			commentIds: [eleventhDraft.id],
		})
		expect(eleventh.status).toBe(429)
		const body = (await eleventh.json()) as { code: string }
		expect(body.code).toBe('RATE_LIMITED')
	})
})

describe('File Comments Integration — attaching-object validation matrix', () => {
	let actorId: string
	let workspaceId: string
	let fileId: string
	let draftId: string

	beforeEach(async () => {
		resetRoundLimiterForTests()
		actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		workspaceId = ws.id
		const f = await insertFile(workspaceId, actorId)
		fileId = f.id
		const app = createApp(actorId)
		const d = await createDraft(app, fileId, { body: 'note' })
		draftId = d.id
	})

	it('returns 400 NO_ATTACHER when the file has no attaching object', async () => {
		const app = createApp(actorId)
		const res = await app.request(
			jsonRequest('POST', `/api/files/${fileId}/comments/rounds`, {
				roundId: randomUUID(),
				targetObjectId: randomUUID(),
				commentIds: [draftId],
			}),
		)
		expect(res.status).toBe(400)
		const body = (await res.json()) as { code: string }
		expect(body.code).toBe('NO_ATTACHER')
	})

	it('returns 400 WRONG_TARGET when targetObjectId is not one of the attachers', async () => {
		const attacher = await insertObject(db, workspaceId, actorId, { type: 'bet' })
		await attachFileToObject(fileId, attacher.id, actorId)
		const app = createApp(actorId)
		const res = await app.request(
			jsonRequest('POST', `/api/files/${fileId}/comments/rounds`, {
				roundId: randomUUID(),
				targetObjectId: randomUUID(),
				commentIds: [draftId],
			}),
		)
		expect(res.status).toBe(400)
		expect(((await res.json()) as { code: string }).code).toBe('WRONG_TARGET')
	})

	it('accepts one attacher when targetObjectId matches it', async () => {
		const attacher = await insertObject(db, workspaceId, actorId, {
			type: 'bet',
			driver: actorId,
		})
		await attachFileToObject(fileId, attacher.id, actorId)
		const app = createApp(actorId)
		const res = await app.request(
			jsonRequest('POST', `/api/files/${fileId}/comments/rounds`, {
				roundId: randomUUID(),
				targetObjectId: attacher.id,
				commentIds: [draftId],
			}),
		)
		expect(res.status).toBe(200)
	})

	it('accepts any of multiple attachers as target', async () => {
		const a = await insertObject(db, workspaceId, actorId, { type: 'bet', driver: actorId })
		const b = await insertObject(db, workspaceId, actorId, { type: 'bet', driver: actorId })
		await attachFileToObject(fileId, a.id, actorId)
		await attachFileToObject(fileId, b.id, actorId)
		const app = createApp(actorId)
		const res = await app.request(
			jsonRequest('POST', `/api/files/${fileId}/comments/rounds`, {
				roundId: randomUUID(),
				targetObjectId: b.id,
				commentIds: [draftId],
			}),
		)
		expect(res.status).toBe(200)
	})

	it('treats only-archived attacher(s) as zero — NO_ATTACHER', async () => {
		const archived = await insertObject(db, workspaceId, actorId, {
			type: 'bet',
			status: 'archived',
		})
		await attachFileToObject(fileId, archived.id, actorId)
		const app = createApp(actorId)
		const res = await app.request(
			jsonRequest('POST', `/api/files/${fileId}/comments/rounds`, {
				roundId: randomUUID(),
				targetObjectId: archived.id,
				commentIds: [draftId],
			}),
		)
		expect(res.status).toBe(400)
		expect(((await res.json()) as { code: string }).code).toBe('NO_ATTACHER')
	})

	it('never allows a round to land on a target that is already archived at request time', async () => {
		// The full mid-flight race (target flips archived AFTER the outer
		// validation reads attachers but BEFORE the tx-inner FOR UPDATE) is
		// what the 409 TARGET_ARCHIVED branch protects against. That race
		// isn't reachable via HTTP without a driver-level hook. What we CAN
		// assert deterministically is the invariant that matters end-to-end:
		// an archived target is never written to, regardless of which branch
		// short-circuits (NO_ATTACHER, WRONG_TARGET, or TARGET_ARCHIVED).
		const attacher = await insertObject(db, workspaceId, actorId, {
			type: 'bet',
			driver: actorId,
			status: 'archived',
		})
		await attachFileToObject(fileId, attacher.id, actorId)
		const app = createApp(actorId)
		const res = await app.request(
			jsonRequest('POST', `/api/files/${fileId}/comments/rounds`, {
				roundId: randomUUID(),
				targetObjectId: attacher.id,
				commentIds: [draftId],
			}),
		)
		expect([400, 409]).toContain(res.status)
		expect(res.status).not.toBe(200)
	})
})

describe('File Comments Integration — legacy file.annotations migration', () => {
	let actorId: string
	let workspaceId: string
	let fileId: string

	beforeEach(async () => {
		resetRoundLimiterForTests()
		actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		workspaceId = ws.id
		const legacyPin = {
			id: 'pin-1',
			pinNumber: 1,
			selector: 'body > div:nth-child(2)',
			bounds: { x: 0.3, y: 0.4, w: 0.1, h: 0.05 },
			comment: 'legacy CTA feedback',
			position: { x: 0.32, y: 0.41 },
		}
		const f = await insertFile(workspaceId, actorId, { annotations: [legacyPin] })
		fileId = f.id
	})

	it('ports legacy pins on first read; a second read does not double-port', async () => {
		const app = createApp(actorId)

		const first = await app.request(jsonRequest('GET', `/api/files/${fileId}/comments`))
		expect(first.status).toBe(200)
		const firstRows = (await first.json()) as Array<{
			body: string
			selector: string | null
			positionDoc: { x: number; y: number }
		}>
		expect(firstRows).toHaveLength(1)
		const [ported] = firstRows
		expect(ported?.body).toBe('legacy CTA feedback')
		expect(ported?.selector).toBe('legacy')
		expect(ported?.positionDoc).toEqual({ x: 0.32, y: 0.41 })

		const second = await app.request(jsonRequest('GET', `/api/files/${fileId}/comments`))
		expect(second.status).toBe(200)
		const secondRows = (await second.json()) as unknown[]
		expect(secondRows).toHaveLength(1)

		const rowsInDb = await db.select().from(fileComments).where(eq(fileComments.fileId, fileId))
		expect(rowsInDb).toHaveLength(1)
	})
})

describe('File Comments Integration — no server-side cancel/undo path', () => {
	it('no cancel or undo endpoint exists on the file-comments surface', async () => {
		const actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		const f = await insertFile(ws.id, actorId)
		const app = createApp(actorId)
		// Any request that names cancel/undo in the path must 404 — the
		// endpoint doesn't exist. Enforces the shape spec §No-gos (Sebk
		// 2026-09-07: send is final).
		const cancel = await app.request(
			jsonRequest('POST', `/api/files/${f.id}/comments/rounds/cancel`, { roundId: randomUUID() }),
		)
		expect(cancel.status).toBe(404)
		const undo = await app.request(
			jsonRequest('POST', `/api/files/${f.id}/comments/rounds/undo`, { roundId: randomUUID() }),
		)
		expect(undo.status).toBe(404)
	})
})

describe('File Comments Integration — workspace authorization', () => {
	let ownerId: string
	let outsiderId: string
	let workspaceId: string
	let fileId: string
	let targetObjectId: string
	let draftId: string

	beforeEach(async () => {
		resetRoundLimiterForTests()
		ownerId = getTestActorId()
		const outsider = await insertActor(db)
		outsiderId = outsider.id
		const ws = await insertWorkspace(db, ownerId)
		workspaceId = ws.id
		const f = await insertFile(workspaceId, ownerId)
		fileId = f.id
		const obj = await insertObject(db, workspaceId, ownerId, { type: 'bet', driver: ownerId })
		targetObjectId = obj.id
		await attachFileToObject(fileId, targetObjectId, ownerId)
		draftId = (await createDraft(createApp(ownerId), fileId, { body: 'private note' })).id
	})

	it('hides the comments of a file from an actor outside its workspace', async () => {
		const res = await createApp(outsiderId).request(
			new Request(`http://localhost/api/files/${fileId}/comments`),
		)
		expect(res.status).toBe(404)
	})

	it('refuses to create a comment for an actor outside the workspace', async () => {
		const res = await createApp(outsiderId).request(
			jsonRequest('POST', `/api/files/${fileId}/comments`, {
				body: 'sneaky',
				positionDoc: { x: 0.1, y: 0.1 },
			}),
		)
		expect(res.status).toBe(404)
		const rows = await db.select().from(fileComments).where(eq(fileComments.fileId, fileId))
		expect(rows).toHaveLength(1)
	})

	it('refuses to update a comment for an actor outside the workspace', async () => {
		const res = await createApp(outsiderId).request(
			jsonRequest('PATCH', `/api/files/${fileId}/comments/${draftId}`, { resolved: true }),
		)
		expect(res.status).toBe(404)
		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, draftId))
		expect(row?.resolvedAt).toBeNull()
	})

	it('refuses to send a round for an actor outside the workspace', async () => {
		const res = await createApp(outsiderId).request(
			jsonRequest('POST', `/api/files/${fileId}/comments/rounds`, {
				roundId: randomUUID(),
				targetObjectId,
				commentIds: [draftId],
			}),
		)
		expect(res.status).toBe(404)
		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, draftId))
		expect(row?.roundId).toBeNull()
		const rollups = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, targetObjectId), eq(events.action, 'commented')))
		expect(rollups).toHaveLength(0)
	})

	it('returns 404 for a file that does not exist', async () => {
		const res = await createApp(ownerId).request(
			new Request(`http://localhost/api/files/${randomUUID()}/comments`),
		)
		expect(res.status).toBe(404)
	})

	it("does not let a comment be changed through another file's URL", async () => {
		const otherFile = await insertFile(workspaceId, ownerId)
		const res = await createApp(ownerId).request(
			jsonRequest('PATCH', `/api/files/${otherFile.id}/comments/${draftId}`, { resolved: true }),
		)
		expect(res.status).toBe(404)
		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, draftId))
		expect(row?.resolvedAt).toBeNull()
	})
})

describe('File Comments Integration — editing a comment written by someone else', () => {
	let authorId: string
	let memberId: string
	let fileId: string
	let draftId: string

	beforeEach(async () => {
		resetRoundLimiterForTests()
		authorId = getTestActorId()
		const member = await insertActor(db)
		memberId = member.id
		const ws = await insertWorkspace(db, authorId)
		await db.insert(workspaceMembers).values({
			workspaceId: ws.id,
			actorId: memberId,
			role: 'member',
		})
		fileId = (await insertFile(ws.id, authorId)).id
		draftId = (await createDraft(createApp(authorId), fileId, { body: 'original' })).id
	})

	it('lets another member resolve and reopen the comment', async () => {
		const app = createApp(memberId)
		const resolved = await app.request(
			jsonRequest('PATCH', `/api/files/${fileId}/comments/${draftId}`, { resolved: true }),
		)
		expect(resolved.status).toBe(200)
		const reopened = await app.request(
			jsonRequest('PATCH', `/api/files/${fileId}/comments/${draftId}`, { resolved: false }),
		)
		expect(reopened.status).toBe(200)
	})

	it('refuses to let another member change what the comment says', async () => {
		const res = await createApp(memberId).request(
			jsonRequest('PATCH', `/api/files/${fileId}/comments/${draftId}`, { body: 'rewritten' }),
		)
		expect(res.status).toBe(403)
		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, draftId))
		expect(row?.body).toBe('original')
	})

	it('refuses a combined edit-and-resolve from another member without applying either', async () => {
		const res = await createApp(memberId).request(
			jsonRequest('PATCH', `/api/files/${fileId}/comments/${draftId}`, {
				body: 'rewritten',
				resolved: true,
			}),
		)
		expect(res.status).toBe(403)
		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, draftId))
		expect(row?.body).toBe('original')
		expect(row?.resolvedAt).toBeNull()
	})

	it('lets the author change what the comment says', async () => {
		const res = await createApp(authorId).request(
			jsonRequest('PATCH', `/api/files/${fileId}/comments/${draftId}`, { body: 'edited' }),
		)
		expect(res.status).toBe(200)
		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, draftId))
		expect(row?.body).toBe('edited')
	})

	it('refuses to let another member change the path of the comment', async () => {
		const res = await createApp(memberId).request(
			jsonRequest('PATCH', `/api/files/${fileId}/comments/${draftId}`, {
				selector: 'body > div:nth-of-type(2)',
			}),
		)
		expect(res.status).toBe(403)
		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, draftId))
		expect(row?.selector).toBeNull()
	})

	it('refuses to change the path once the comment is in a round', async () => {
		await db.update(fileComments).set({ roundId: randomUUID() }).where(eq(fileComments.id, draftId))
		const res = await createApp(authorId).request(
			jsonRequest('PATCH', `/api/files/${fileId}/comments/${draftId}`, {
				selector: 'body > div:nth-of-type(2)',
			}),
		)
		expect(res.status).toBe(409)
		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, draftId))
		expect(row?.selector).toBeNull()
	})

	it('lets the author change the path of a comment that is not in a round', async () => {
		const res = await createApp(authorId).request(
			jsonRequest('PATCH', `/api/files/${fileId}/comments/${draftId}`, {
				selector: 'body > div:nth-of-type(2)',
			}),
		)
		expect(res.status).toBe(200)
		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, draftId))
		expect(row?.selector).toBe('body > div:nth-of-type(2)')
	})
})

describe('File Comments Integration — overlapping sends', () => {
	let actorId: string
	let workspaceId: string
	let fileId: string
	let targetObjectId: string

	beforeEach(async () => {
		resetRoundLimiterForTests()
		actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		workspaceId = ws.id
		fileId = (await insertFile(workspaceId, actorId)).id
		targetObjectId = (
			await insertObject(db, workspaceId, actorId, { type: 'bet', driver: actorId })
		).id
		await attachFileToObject(fileId, targetObjectId, actorId)
	})

	function send(
		app: ReturnType<typeof createApp>,
		roundId: string,
		commentIds: string[],
		target = targetObjectId,
	) {
		return app.request(
			jsonRequest('POST', `/api/files/${fileId}/comments/rounds`, {
				roundId,
				targetObjectId: target,
				commentIds,
			}),
		)
	}

	async function rollupEventCount() {
		const rows = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, targetObjectId), eq(events.action, 'commented')))
		return rows.length
	}

	it('posts one rollup event when the same round is sent twice at once', async () => {
		const app = createApp(actorId)
		const draft = await createDraft(app, fileId, { body: 'x' })
		const roundId = randomUUID()

		const [a, b] = await Promise.all([
			send(app, roundId, [draft.id]),
			send(app, roundId, [draft.id]),
		])

		expect(a.status).toBe(200)
		expect(b.status).toBe(200)
		const aBody = (await a.json()) as { rollupEventId: number; count: number }
		const bBody = (await b.json()) as { rollupEventId: number; count: number }
		expect(aBody.rollupEventId).toBe(bBody.rollupEventId)
		expect(aBody.rollupEventId).not.toBe(0)
		expect(aBody.count).toBe(1)
		expect(await rollupEventCount()).toBe(1)
	})

	it('lets only one of two different rounds claim the same comment', async () => {
		const app = createApp(actorId)
		const draft = await createDraft(app, fileId, { body: 'x' })

		const results = await Promise.all([
			send(app, randomUUID(), [draft.id]),
			send(app, randomUUID(), [draft.id]),
		])

		expect(results.map((r) => r.status).sort()).toEqual([200, 400])
		const loser = results.find((r) => r.status === 400)
		expect(((await loser?.json()) as { code: string }).code).toBe('STALE_COMMENTS')
		expect(await rollupEventCount()).toBe(1)
	})

	it('answers STALE_COMMENTS when a comment was already sent in an earlier round', async () => {
		const app = createApp(actorId)
		const draft = await createDraft(app, fileId, { body: 'x' })
		const first = await send(app, randomUUID(), [draft.id])
		expect(first.status).toBe(200)

		const second = await send(app, randomUUID(), [draft.id])

		expect(second.status).toBe(400)
		expect(((await second.json()) as { code: string }).code).toBe('STALE_COMMENTS')
		expect(await rollupEventCount()).toBe(1)
	})

	it('reports the original rollup event when a retry names a different target', async () => {
		const app = createApp(actorId)
		const draft = await createDraft(app, fileId, { body: 'x' })
		const roundId = randomUUID()
		const first = await send(app, roundId, [draft.id])
		const firstBody = (await first.json()) as { rollupEventId: number }
		const otherObject = await insertObject(db, workspaceId, actorId, {
			type: 'bet',
			driver: actorId,
		})
		await attachFileToObject(fileId, otherObject.id, actorId)

		const retry = await send(app, roundId, [draft.id], otherObject.id)

		expect(retry.status).toBe(200)
		expect(((await retry.json()) as { rollupEventId: number }).rollupEventId).toBe(
			firstBody.rollupEventId,
		)
	})
})

describe('File Comments Integration — text anchor', () => {
	let actorId: string
	let fileId: string
	const anchor = { quote: 'the quoted passage', prefix: 'text before ', suffix: ' text after' }

	beforeEach(async () => {
		resetRoundLimiterForTests()
		actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		const f = await insertFile(ws.id, actorId)
		fileId = f.id
	})

	function post(app: ReturnType<typeof createApp>, extra: Record<string, unknown>) {
		return app.request(
			jsonRequest('POST', `/api/files/${fileId}/comments`, {
				body: 'a comment',
				positionDoc: { x: 0.25, y: 0.5 },
				...extra,
			}),
		)
	}

	it('lists, and resolves, comments both with and without a text anchor', async () => {
		const app = createApp(actorId)
		const pin = await post(app, {})
		const text = await post(app, { textAnchor: anchor })
		expect(pin.status).toBe(201)
		expect(text.status).toBe(201)
		const pinJson = (await pin.json()) as { id: string }
		const textJson = (await text.json()) as { id: string }

		const listRes = await app.request(jsonGet(`/api/files/${fileId}/comments`))
		expect(listRes.status).toBe(200)
		const list = (await listRes.json()) as Array<{ id: string; textAnchor: unknown }>
		expect(list.find((c) => c.id === pinJson.id)?.textAnchor).toBeNull()
		expect(list.find((c) => c.id === textJson.id)?.textAnchor).toEqual(anchor)

		for (const id of [pinJson.id, textJson.id]) {
			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${fileId}/comments/${id}`, { resolved: true }),
			)
			expect(res.status).toBe(200)
			expect(((await res.json()) as { resolvedAt: string | null }).resolvedAt).not.toBeNull()
		}
	})

	it('stores the anchor in text_anchor and leaves the legacy selector alone', async () => {
		const app = createApp(actorId)
		const res = await post(app, { textAnchor: anchor })
		const { id } = (await res.json()) as { id: string }

		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, id))
		expect(row?.textAnchor).toEqual(anchor)
		expect(row?.selector).toBeNull()
	})

	it('keeps position_doc required for a text comment', async () => {
		const app = createApp(actorId)
		const res = await app.request(
			jsonRequest('POST', `/api/files/${fileId}/comments`, { body: 'x', textAnchor: anchor }),
		)
		expect(res.status).toBe(400)
	})

	it('accepts a 500 character quote and refuses 501', async () => {
		const app = createApp(actorId)
		const ok = await post(app, { textAnchor: { ...anchor, quote: 'q'.repeat(500) } })
		const tooLong = await post(app, { textAnchor: { ...anchor, quote: 'q'.repeat(501) } })
		expect(ok.status).toBe(201)
		expect(tooLong.status).toBe(400)
	})
})

describe('File Comments Integration — round target stays in the file workspace', () => {
	it('does not treat an object from another workspace as an attaching object', async () => {
		resetRoundLimiterForTests()
		const actorId = getTestActorId()
		const otherActor = await insertActor(db)
		const { id: workspaceId } = await insertWorkspace(db, actorId)
		const { id: otherWorkspaceId } = await insertWorkspace(db, otherActor.id)
		const file = await insertFile(workspaceId, actorId)
		// An attached edge from an object in another workspace onto this file.
		const foreignObject = await insertObject(db, otherWorkspaceId, otherActor.id, {
			type: 'bet',
			driver: otherActor.id,
		})
		await attachFileToObject(file.id, foreignObject.id, actorId)
		const app = createApp(actorId)
		const draft = await createDraft(app, file.id, { body: 'needs a second look' })

		const res = await app.request(
			jsonRequest('POST', `/api/files/${file.id}/comments/rounds`, {
				roundId: randomUUID(),
				targetObjectId: foreignObject.id,
				commentIds: [draft.id],
			}),
		)

		expect(res.status).toBe(400)
		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, draft.id))
		expect(row?.roundId).toBeNull()
		const rollups = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, foreignObject.id), eq(events.action, 'commented')))
		expect(rollups).toHaveLength(0)
	})
})

describe('File Comments Integration — flow and chat receivers', () => {
	let actorId: string
	let workspaceId: string

	beforeEach(async () => {
		resetRoundLimiterForTests()
		evaluateAndRespond.mockClear()
		actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		workspaceId = ws.id
	})

	async function pinToFlow(fileId: string, driver: string | null, status = 'active') {
		return insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status,
			driver,
			metadata: { views: [{ name: 'Prospects', file_id: fileId }] },
		})
	}

	async function madeInChat(
		fileId: string,
		agentId: string,
		members: string[] = [actorId, agentId],
	) {
		const chat = await insertConversation(db, workspaceId, actorId, { title: 'Mockup chat' })
		for (const id of members) {
			await db.insert(conversationParticipants).values({ conversationId: chat.id, actorId: id })
		}
		await db.insert(relationships).values({
			sourceType: 'conversation',
			sourceId: chat.id,
			targetType: 'file',
			targetId: fileId,
			type: 'has_file',
			createdBy: agentId,
		})
		return chat
	}

	async function newAgent() {
		const agent = await insertActor(db, { type: 'agent', email: null })
		await ensureWorkspaceMember(db, workspaceId, agent.id)
		return agent
	}

	function send(
		app: ReturnType<typeof createApp>,
		fileId: string,
		payload: {
			targetObjectId: string
			targetKind?: string
			mentionAgentId?: string
			commentIds: string[]
			roundId?: string
		},
	) {
		return app.request(
			jsonRequest('POST', `/api/files/${fileId}/comments/rounds`, {
				roundId: payload.roundId ?? randomUUID(),
				...payload,
			}),
		)
	}

	it('lists the flow a file is pinned to, with its driver', async () => {
		const file = await insertFile(workspaceId, actorId)
		const flow = await pinToFlow(file.id, actorId)
		const app = createApp(actorId)
		const res = await app.request(jsonGet(`/api/files/${file.id}/comments/receivers`))
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			receivers: { kind: string; id: string; receiverId: string | null }[]
		}
		expect(body.receivers).toMatchObject([{ kind: 'flow', id: flow.id, receiverId: actorId }])
	})

	it('lists no receivers for a file with no flow and no chat, and skips archived flows', async () => {
		const file = await insertFile(workspaceId, actorId)
		await pinToFlow(file.id, actorId, 'archived')
		const app = createApp(actorId)
		const res = await app.request(jsonGet(`/api/files/${file.id}/comments/receivers`))
		expect(((await res.json()) as { receivers: unknown[] }).receivers).toEqual([])
	})

	it('sends a round to a pinned flow as one comment mentioning its driver', async () => {
		const file = await insertFile(workspaceId, actorId)
		const flow = await pinToFlow(file.id, actorId)
		const app = createApp(actorId)
		const draft = await createDraft(app, file.id, { body: 'tighten the header' })

		const res = await send(app, file.id, {
			targetObjectId: flow.id,
			targetKind: 'flow',
			commentIds: [draft.id],
		})

		expect(res.status).toBe(200)
		const rollups = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, flow.id), eq(events.action, 'commented')))
		expect(rollups).toHaveLength(1)
		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, draft.id))
		expect(row?.roundId).not.toBeNull()
	})

	it('refuses a flow the file is not pinned to', async () => {
		const file = await insertFile(workspaceId, actorId)
		const other = await insertObject(db, workspaceId, actorId, { type: 'loop', driver: actorId })
		const app = createApp(actorId)
		const draft = await createDraft(app, file.id, { body: 'note' })

		const none = await send(app, file.id, {
			targetObjectId: other.id,
			targetKind: 'flow',
			commentIds: [draft.id],
		})
		expect(none.status).toBe(400)
		expect(((await none.json()) as { code: string }).code).toBe('NO_ATTACHER')

		await pinToFlow(file.id, actorId)
		const wrong = await send(app, file.id, {
			targetObjectId: other.id,
			targetKind: 'flow',
			commentIds: [draft.id],
		})
		expect(wrong.status).toBe(400)
		expect(((await wrong.json()) as { code: string }).code).toBe('WRONG_TARGET')
	})

	it('lists the chat a file was made in with the agent that wrote it', async () => {
		const agent = await newAgent()
		const file = await insertFile(workspaceId, agent.id)
		const chat = await madeInChat(file.id, agent.id)
		const app = createApp(actorId)
		const res = await app.request(jsonGet(`/api/files/${file.id}/comments/receivers`))
		const body = (await res.json()) as {
			receivers: { kind: string; id: string; receiverId: string | null; receiverType: string }[]
		}
		expect(body.receivers).toMatchObject([
			{ kind: 'chat', id: chat.id, receiverId: agent.id, receiverType: 'agent' },
		])
	})

	it('does not offer a chat the sender is not in', async () => {
		const agent = await newAgent()
		const file = await insertFile(workspaceId, agent.id)
		await madeInChat(file.id, agent.id, [agent.id])
		const app = createApp(actorId)
		const res = await app.request(jsonGet(`/api/files/${file.id}/comments/receivers`))
		expect(((await res.json()) as { receivers: unknown[] }).receivers).toEqual([])
	})

	it('does not offer a chat the sender archived, and refuses a send to it', async () => {
		const agent = await newAgent()
		const file = await insertFile(workspaceId, agent.id)
		const chat = await madeInChat(file.id, agent.id)
		await db
			.update(conversationParticipants)
			.set({ archived: true })
			.where(
				and(
					eq(conversationParticipants.conversationId, chat.id),
					eq(conversationParticipants.actorId, actorId),
				),
			)
		const app = createApp(actorId)
		const res = await app.request(jsonGet(`/api/files/${file.id}/comments/receivers`))
		expect(((await res.json()) as { receivers: unknown[] }).receivers).toEqual([])

		const draft = await createDraft(app, file.id, { body: 'make the card taller' })
		const sent = await send(app, file.id, {
			targetObjectId: chat.id,
			targetKind: 'chat',
			commentIds: [draft.id],
		})
		expect(sent.status).toBe(400)
		const posted = await db.select().from(messages).where(eq(messages.conversationId, chat.id))
		expect(posted).toHaveLength(0)
	})

	it('still offers a chat only the agent archived', async () => {
		const agent = await newAgent()
		const file = await insertFile(workspaceId, agent.id)
		const chat = await madeInChat(file.id, agent.id)
		await db
			.update(conversationParticipants)
			.set({ archived: true })
			.where(
				and(
					eq(conversationParticipants.conversationId, chat.id),
					eq(conversationParticipants.actorId, agent.id),
				),
			)
		const app = createApp(actorId)
		const res = await app.request(jsonGet(`/api/files/${file.id}/comments/receivers`))
		expect(((await res.json()) as { receivers: { id: string }[] }).receivers).toMatchObject([
			{ id: chat.id },
		])
	})

	it('sends a round to the chat as one message tagging the agent, and wakes it', async () => {
		const agent = await newAgent()
		const file = await insertFile(workspaceId, agent.id)
		const chat = await madeInChat(file.id, agent.id)
		const app = createApp(actorId)
		const draft = await createDraft(app, file.id, { body: 'make the card taller' })

		const res = await send(app, file.id, {
			targetObjectId: chat.id,
			targetKind: 'chat',
			commentIds: [draft.id],
		})

		expect(res.status).toBe(200)
		const posted = await db.select().from(messages).where(eq(messages.conversationId, chat.id))
		expect(posted).toHaveLength(1)
		expect(posted[0]?.actorId).toBe(actorId)
		expect(posted[0]?.metadata).toMatchObject({ mentions: [agent.id] })
		expect(posted[0]?.content).toContain(file.id)
		expect(evaluateAndRespond).toHaveBeenCalledTimes(1)
		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, draft.id))
		expect(row?.roundId).not.toBeNull()
	})

	it('posts the chat message once when the same round is sent twice', async () => {
		const agent = await newAgent()
		const file = await insertFile(workspaceId, agent.id)
		const chat = await madeInChat(file.id, agent.id)
		const app = createApp(actorId)
		const draft = await createDraft(app, file.id, { body: 'again' })
		const roundId = randomUUID()
		const payload = {
			roundId,
			targetObjectId: chat.id,
			targetKind: 'chat',
			commentIds: [draft.id],
		}

		expect((await send(app, file.id, payload)).status).toBe(200)
		expect((await send(app, file.id, payload)).status).toBe(200)

		const posted = await db.select().from(messages).where(eq(messages.conversationId, chat.id))
		expect(posted).toHaveLength(1)
		expect(evaluateAndRespond).toHaveBeenCalledTimes(1)
	})

	it('still sends to an attached bet when the file also has a flow', async () => {
		const file = await insertFile(workspaceId, actorId)
		await pinToFlow(file.id, actorId)
		const bet = await insertObject(db, workspaceId, actorId, { type: 'bet', driver: actorId })
		await attachFileToObject(file.id, bet.id, actorId)
		const app = createApp(actorId)
		const draft = await createDraft(app, file.id, { body: 'note' })

		const res = await send(app, file.id, { targetObjectId: bet.id, commentIds: [draft.id] })

		expect(res.status).toBe(200)
		const rollups = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, bet.id), eq(events.action, 'commented')))
		expect(rollups).toHaveLength(1)
	})

	it('sends a round to a picked agent in the sender direct chat when the file has no receiver', async () => {
		const agent = await newAgent()
		const file = await insertFile(workspaceId, actorId)
		const app = createApp(actorId)
		const draft = await createDraft(app, file.id, { body: 'make the card taller' })

		const res = await send(app, file.id, {
			targetObjectId: agent.id,
			targetKind: 'agent',
			commentIds: [draft.id],
		})

		expect(res.status).toBe(200)
		const [dm] = await db
			.select()
			.from(conversations)
			.where(eq(conversations.directPairKey, directPairKey(actorId, agent.id)))
		expect(dm).toBeDefined()
		const posted = await db
			.select()
			.from(messages)
			.where(eq(messages.conversationId, dm?.id ?? ''))
		expect(posted).toHaveLength(1)
		expect(posted[0]?.actorId).toBe(actorId)
		expect(posted[0]?.metadata).toMatchObject({ mentions: [agent.id] })
		// The file is linked, and its id is there for the agent to read it.
		expect(posted[0]?.content).toContain(`/files/${file.id}`)
		expect(posted[0]?.content).toContain(`File id: ${file.id}`)
		expect(evaluateAndRespond).toHaveBeenCalledTimes(1)
		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, draft.id))
		expect(row?.roundId).not.toBeNull()
	})

	it('reuses the direct chat that already exists, and posts once when the round is sent twice', async () => {
		const agent = await newAgent()
		const file = await insertFile(workspaceId, actorId)
		const app = createApp(actorId)
		const draft = await createDraft(app, file.id, { body: 'again' })
		const roundId = randomUUID()
		const payload = {
			roundId,
			targetObjectId: agent.id,
			targetKind: 'agent',
			commentIds: [draft.id],
		}

		expect((await send(app, file.id, payload)).status).toBe(200)
		expect((await send(app, file.id, payload)).status).toBe(200)

		const dms = await db
			.select()
			.from(conversations)
			.where(eq(conversations.directPairKey, directPairKey(actorId, agent.id)))
		expect(dms).toHaveLength(1)
		const posted = await db
			.select()
			.from(messages)
			.where(eq(messages.conversationId, dms[0]?.id ?? ''))
		expect(posted).toHaveLength(1)
		expect(evaluateAndRespond).toHaveBeenCalledTimes(1)
	})

	it('refuses a picked agent that is a person, the sender, or in another workspace', async () => {
		const file = await insertFile(workspaceId, actorId)
		const app = createApp(actorId)
		const person = await insertActor(db, { type: 'human', email: null })
		await ensureWorkspaceMember(db, workspaceId, person.id)
		const outsider = await insertActor(db, { type: 'agent', email: null })

		for (const target of [person.id, actorId, outsider.id]) {
			const draft = await createDraft(app, file.id, { body: 'note' })
			const res = await send(app, file.id, {
				targetObjectId: target,
				targetKind: 'agent',
				commentIds: [draft.id],
			})
			expect(res.status).toBe(400)
			expect(((await res.json()) as { code: string }).code).toBe('UNKNOWN_AGENT')
		}
		const posted = await db.select().from(messages)
		expect(posted.filter((m) => m.content.includes(file.id))).toHaveLength(0)
	})

	it('wakes the picked agent in place of the driver when the round goes to a bet', async () => {
		const agent = await newAgent()
		const file = await insertFile(workspaceId, actorId)
		const bet = await insertObject(db, workspaceId, actorId, { type: 'bet', driver: actorId })
		await attachFileToObject(file.id, bet.id, actorId)
		const app = createApp(actorId)
		const draft = await createDraft(app, file.id, { body: 'note' })

		const res = await send(app, file.id, {
			targetObjectId: bet.id,
			mentionAgentId: agent.id,
			commentIds: [draft.id],
		})

		expect(res.status).toBe(200)
		const [rollup] = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, bet.id), eq(events.action, 'commented')))
		expect((rollup?.data as { mentions?: string[] }).mentions).toEqual([agent.id])
	})

	it('keeps the driver as the receiver when no agent is picked', async () => {
		const file = await insertFile(workspaceId, actorId)
		const driver = await newAgent()
		const bet = await insertObject(db, workspaceId, actorId, { type: 'bet', driver: driver.id })
		await attachFileToObject(file.id, bet.id, actorId)
		const app = createApp(actorId)
		const draft = await createDraft(app, file.id, { body: 'note' })

		const res = await send(app, file.id, { targetObjectId: bet.id, commentIds: [draft.id] })

		expect(res.status).toBe(200)
		const [rollup] = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, bet.id), eq(events.action, 'commented')))
		expect((rollup?.data as { mentions?: string[] }).mentions).toEqual([driver.id])
	})
})

describe('File Comments Integration — attachments on a comment', () => {
	let actorId: string
	let workspaceId: string
	let fileId: string
	let targetObjectId: string

	const mark = {
		kind: 'comment',
		pageId: null,
		pageSource: null,
		elementText: 'Title',
		bounds: { x: 0, y: 0, w: 1, h: 0.1 },
	}

	beforeEach(async () => {
		resetRoundLimiterForTests()
		actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		workspaceId = ws.id
		fileId = (await insertFile(workspaceId, actorId, { name: 'mockup.html' })).id
		targetObjectId = (
			await insertObject(db, workspaceId, actorId, { type: 'bet', driver: actorId })
		).id
		await attachFileToObject(fileId, targetObjectId, actorId)
	})

	async function uploaded(name: string, inWorkspace = workspaceId) {
		const f = await insertFile(inWorkspace, actorId, { name })
		return { fileId: f.id, name }
	}

	function post(app: ReturnType<typeof createApp>, body: unknown) {
		return app.request(jsonRequest('POST', `/api/files/${fileId}/comments`, body))
	}

	it('stores only ids, and reads names and titles from the workspace', async () => {
		const app = createApp(actorId)
		const shot = await uploaded('shot.png')
		const item = await insertObject(db, workspaceId, actorId, {
			type: 'task',
			title: 'Header spec',
		})
		const res = await post(app, {
			body: 'Make it wider',
			positionDoc: { x: 0.5, y: 0.5 },
			attachments: { files: [{ fileId: shot.fileId }], refs: [{ id: item.id }] },
		})
		expect(res.status).toBe(201)
		const created = (await res.json()) as { id: string; attachments: unknown }
		const expected = {
			files: [{ fileId: shot.fileId, name: 'shot.png', mimeType: 'text/html', sizeBytes: 100 }],
			refs: [{ id: item.id, title: 'Header spec', type: 'task' }],
		}
		expect(created.attachments).toEqual(expected)

		const [row] = await db.select().from(fileComments).where(eq(fileComments.id, created.id))
		expect(row?.attachments).toEqual({
			files: [{ fileId: shot.fileId }],
			refs: [{ id: item.id }],
		})

		const list = (await (
			await app.request(jsonGet(`/api/files/${fileId}/comments`))
		).json()) as Array<{
			id: string
			attachments: unknown
		}>
		expect(list.find((c) => c.id === created.id)?.attachments).toEqual(expected)
	})

	it('leaves out a file that was deleted after it was attached', async () => {
		const app = createApp(actorId)
		const shot = await uploaded('shot.png')
		const res = await post(app, {
			body: 'x',
			positionDoc: { x: 0.5, y: 0.5 },
			attachments: { files: [{ fileId: shot.fileId }], refs: [] },
		})
		const created = (await res.json()) as { id: string }
		await db.delete(files).where(eq(files.id, shot.fileId))
		const list = (await (
			await app.request(jsonGet(`/api/files/${fileId}/comments`))
		).json()) as Array<{
			id: string
			attachments: unknown
		}>
		expect(list.find((c) => c.id === created.id)?.attachments).toBeNull()
	})

	it('refuses a file that is not in the workspace', async () => {
		const other = await insertWorkspace(db, actorId)
		const stranger = await uploaded('stranger.png', other.id)
		const res = await post(createApp(actorId), {
			body: 'x',
			positionDoc: { x: 0.5, y: 0.5 },
			attachments: { files: [{ fileId: stranger.fileId }], refs: [] },
		})
		expect(res.status).toBe(400)
	})

	it('carries the files on the round comment and names them next to their element', async () => {
		const app = createApp(actorId)
		const shot = await uploaded('shot.png')
		const created = (await (
			await post(app, {
				body: 'Make it wider',
				positionDoc: { x: 0.5, y: 0.5 },
				selector: 'body > h1',
				designMark: mark,
				attachments: { files: [{ fileId: shot.fileId }], refs: [] },
			})
		).json()) as { id: string }

		const res = await app.request(
			jsonRequest('POST', `/api/files/${fileId}/comments/rounds`, {
				roundId: randomUUID(),
				targetObjectId,
				commentIds: [created.id],
			}),
		)
		expect(res.status).toBe(200)

		const [rollup] = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, targetObjectId), eq(events.action, 'commented')))
		// biome-ignore lint/suspicious/noExplicitAny: event data is jsonb
		const data = rollup?.data as any
		expect(data.attachmentFileIds).toEqual([shot.fileId])
		expect(data.content).toContain(`shot.png (file id ${shot.fileId})`)
	})

	it('carries as many files as a comment holds and says how many were left out', async () => {
		const app = createApp(actorId)
		const many = await Promise.all(Array.from({ length: 12 }, (_, i) => uploaded(`s${i}.png`)))
		const first = (await (
			await post(app, {
				body: 'a',
				positionDoc: { x: 0.5, y: 0.5 },
				attachments: { files: many.slice(0, 6).map((f) => ({ fileId: f.fileId })), refs: [] },
			})
		).json()) as { id: string }
		const second = (await (
			await post(app, {
				body: 'b',
				positionDoc: { x: 0.5, y: 0.5 },
				attachments: { files: many.slice(6).map((f) => ({ fileId: f.fileId })), refs: [] },
			})
		).json()) as { id: string }

		const res = await app.request(
			jsonRequest('POST', `/api/files/${fileId}/comments/rounds`, {
				roundId: randomUUID(),
				targetObjectId,
				commentIds: [first.id, second.id],
			}),
		)
		expect(res.status).toBe(200)
		const [rollup] = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, targetObjectId), eq(events.action, 'commented')))
		// biome-ignore lint/suspicious/noExplicitAny: event data is jsonb
		const data = rollup?.data as any
		expect(data.attachmentFileIds).toEqual(many.slice(0, 10).map((f) => f.fileId))
		expect(data.content).toContain('2 more attached files not carried here')
	})

	it('carries the files on the message when the round goes to a picked agent', async () => {
		const agent = await insertActor(db, { type: 'agent', email: null })
		await ensureWorkspaceMember(db, workspaceId, agent.id)
		const app = createApp(actorId)
		const file = await insertFile(workspaceId, actorId)
		const shot = await uploaded('shot.png')
		const created = (await (
			await app.request(
				jsonRequest('POST', `/api/files/${file.id}/comments`, {
					body: 'Make it wider',
					positionDoc: { x: 0.5, y: 0.5 },
					attachments: { files: [{ fileId: shot.fileId }], refs: [] },
				}),
			)
		).json()) as { id: string }

		const res = await app.request(
			jsonRequest('POST', `/api/files/${file.id}/comments/rounds`, {
				roundId: randomUUID(),
				targetObjectId: agent.id,
				targetKind: 'agent',
				commentIds: [created.id],
			}),
		)
		expect(res.status).toBe(200)
		const [dm] = await db
			.select()
			.from(conversations)
			.where(eq(conversations.directPairKey, directPairKey(actorId, agent.id)))
		const [posted] = await db
			.select()
			.from(messages)
			.where(eq(messages.conversationId, dm?.id ?? ''))
		expect(posted?.metadata).toMatchObject({
			mentions: [agent.id],
			attachments: [
				{ file_id: shot.fileId, name: 'shot.png', mime_type: 'image/png', size_bytes: 100 },
			],
		})
	})
})
