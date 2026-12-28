import { createHash, randomUUID } from 'node:crypto'
import { PDFDocument } from '@cantoo/pdf-lib'
import { OpenAPIHono } from '@hono/zod-openapi'
import { events, files, relationships } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { capturePosthogEvent } from '../../lib/analytics/posthog'
import { insertObject, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { drawingPng, encryptedPdf, plainPdf } from '../signature-fixtures'
import { db, getTestActorId } from './global-setup'

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn().mockResolvedValue('sent'),
}))

const { default: fileSignRoutes } = await import('../../routes/file-sign')

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')

type Caller = { actorType?: string; role?: string; failPut?: boolean }

// Real bytes go in and come out of this in-memory storage: the route stores the signed copy there
// and the tests read it back and open it as a PDF.
function createApp(caller: Caller = {}) {
	const bytes = new Map<string, Buffer>()
	const app = new OpenAPIHono()
	app.use('*', async (c, next) => {
		c.set('db' as never, db as never)
		c.set('actorId' as never, getTestActorId() as never)
		c.set('actorType' as never, (caller.actorType ?? 'human') as never)
		c.set('workspaceRole' as never, (caller.role ?? 'owner') as never)
		c.set(
			'storageProvider' as never,
			{
				put: async (key: string, data: Buffer) => {
					if (caller.failPut) throw new Error('storage down')
					bytes.set(key, data)
				},
				get: async (key: string) => bytes.get(key) ?? Buffer.alloc(0),
				delete: async (key: string) => void bytes.delete(key),
			} as never,
		)
		await next()
	})
	// The real app turns an error that carries a status (a viewer's write) into that status.
	app.onError((err, c) => {
		const status = (err as { status?: number }).status ?? 500
		return c.json({ error: { message: err.message } }, status as 403)
	})
	app.route('/api/files', fileSignRoutes as never)
	return { app, bytes }
}

const tracked = () =>
	vi
		.mocked(capturePosthogEvent)
		.mock.calls.filter(([name]) => name === 'document_signed')
		.map(([, , props]) => props as Record<string, unknown>)

describe('POST /api/files/:id/sign', () => {
	let workspaceId: string
	let headers: Record<string, string>

	beforeEach(async () => {
		vi.mocked(capturePosthogEvent).mockClear()
		workspaceId = (await insertWorkspace(db, getTestActorId())).id
		headers = { 'X-Workspace-Id': workspaceId }
	})

	async function storeOriginal(
		bytes: Map<string, Buffer>,
		pdf: Buffer,
		over: Record<string, unknown> = {},
	) {
		const id = randomUUID()
		const storageKey = `test/${id}`
		bytes.set(storageKey, pdf)
		const [row] = await db
			.insert(files)
			.values({
				id,
				workspaceId,
				name: 'year-end-2025.pdf',
				mimeType: 'application/pdf',
				sizeBytes: pdf.byteLength,
				storageKey,
				contentHash: sha256(pdf),
				createdBy: getTestActorId(),
				...over,
			})
			.returning()
		return row as typeof files.$inferSelect
	}

	const attach = (objectId: string, fileId: string) =>
		db.insert(relationships).values({
			sourceType: 'object',
			sourceId: objectId,
			targetType: 'file',
			targetId: fileId,
			type: 'attached',
			createdBy: getTestActorId(),
		})

	const sign = (app: OpenAPIHono, fileId: string, png: Buffer = drawingPng(), extra = {}) =>
		app.request(
			jsonRequest(
				'POST',
				`/api/files/${fileId}/sign`,
				{ signature_png: png.toString('base64') },
				{ ...headers, ...extra },
			),
		)

	it('saves a signed copy next to the original, on every record the original is on', async () => {
		const { app, bytes } = createApp()
		const pdf = await plainPdf(2)
		const original = await storeOriginal(bytes, pdf)
		const company = await insertObject(db, workspaceId, getTestActorId(), { type: 'company' })
		const task = await insertObject(db, workspaceId, getTestActorId(), { type: 'task' })
		await attach(company?.id as string, original.id)
		await attach(task?.id as string, original.id)

		const res = await sign(app, original.id)
		expect(res.status).toBe(201)
		const body = (await res.json()) as { id: string; name: string; signature_pages: number }
		expect(body.signature_pages).toBe(1)
		expect(body.name).toMatch(/-signed\.pdf$/)

		// The signed bytes open as a PDF with one more page; the original is exactly as it was.
		const signedBytes = bytes.get(`workspaces/${workspaceId}/files/${body.id}`) as Buffer
		expect((await PDFDocument.load(signedBytes)).getPageCount()).toBe(3)
		expect(bytes.get(original.storageKey)?.equals(pdf)).toBe(true)
		const [originalRow] = await db.select().from(files).where(eq(files.id, original.id))
		expect(originalRow?.contentHash).toBe(sha256(pdf))

		const [signedRow] = await db.select().from(files).where(eq(files.id, body.id))
		expect(signedRow?.contentHash).toBe(sha256(signedBytes))
		expect(signedRow?.sizeBytes).toBe(signedBytes.byteLength)

		// Attached to both records, and derived from the original.
		const attached = await db
			.select()
			.from(relationships)
			.where(and(eq(relationships.targetId, body.id), eq(relationships.type, 'attached')))
		expect(attached.map((r) => r.sourceId).sort()).toEqual([company?.id, task?.id].sort())
		const derived = await db
			.select()
			.from(relationships)
			.where(and(eq(relationships.sourceId, body.id), eq(relationships.type, 'derived_from')))
		expect(derived).toHaveLength(1)
		expect(derived[0]?.targetId).toBe(original.id)

		// One audit event on the signed file with the facts and the signed file's SHA-256.
		const [signedEvent] = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, body.id), eq(events.action, 'signed')))
		const data = signedEvent?.data as Record<string, unknown>
		expect(data.original_sha256).toBe(sha256(pdf))
		expect(data.signed_sha256).toBe(sha256(signedBytes))
		expect(data.original_file_id).toBe(original.id)
		expect(data.signature_pages).toBe(1)
	})

	it('sends document_signed once, with flags and counts only', async () => {
		const { app, bytes } = createApp()
		const original = await storeOriginal(bytes, await plainPdf())
		const company = await insertObject(db, workspaceId, getTestActorId(), { type: 'company' })
		await attach(company?.id as string, original.id)

		await sign(app, original.id)
		expect(tracked()).toEqual([
			{
				workspace_id: workspaceId,
				file_type: 'pdf',
				signature_pages: 1,
				failed: false,
				on_company: 'yes',
				error_category: '',
			},
		])
	})

	it('says on_company no when the original is on no company record', async () => {
		const { app, bytes } = createApp()
		const original = await storeOriginal(bytes, await plainPdf())
		const task = await insertObject(db, workspaceId, getTestActorId(), { type: 'task' })
		await attach(task?.id as string, original.id)
		await sign(app, original.id)
		expect(tracked()[0]?.on_company).toBe('no')
	})

	it('adds a second signature page when the signed copy is signed again', async () => {
		const { app, bytes } = createApp()
		const original = await storeOriginal(bytes, await plainPdf(1))
		const first = (await (await sign(app, original.id)).json()) as { id: string }
		const second = (await (await sign(app, first.id)).json()) as {
			id: string
			signature_pages: number
		}
		expect(second.signature_pages).toBe(2)
		const signedTwice = bytes.get(`workspaces/${workspaceId}/files/${second.id}`) as Buffer
		expect((await PDFDocument.load(signedTwice)).getPageCount()).toBe(3)
		expect(tracked().map((p) => p.signature_pages)).toEqual([1, 2])
	})

	it('refuses an agent and sends nothing', async () => {
		const { app, bytes } = createApp({ actorType: 'agent' })
		const original = await storeOriginal(bytes, await plainPdf())
		const res = await sign(app, original.id)
		expect(res.status).toBe(403)
		expect(tracked()).toEqual([])
		expect(await db.select().from(files).where(eq(files.workspaceId, workspaceId))).toHaveLength(1)
	})

	it('refuses a model that holds a person key and calls through MCP', async () => {
		const { app, bytes } = createApp({ actorType: 'human' })
		const original = await storeOriginal(bytes, await plainPdf())
		const res = await sign(app, original.id, drawingPng(), { 'x-client-source': 'mcp' })
		expect(res.status).toBe(403)
		expect(tracked()).toEqual([])
		expect(await db.select().from(files).where(eq(files.workspaceId, workspaceId))).toHaveLength(1)
	})

	it('refuses a viewer', async () => {
		const { app, bytes } = createApp({ role: 'viewer' })
		const original = await storeOriginal(bytes, await plainPdf())
		const res = await sign(app, original.id)
		expect(res.status).toBe(403)
		expect(tracked()).toEqual([])
	})

	it('refuses an empty drawing and counts it as failed', async () => {
		const { app, bytes } = createApp()
		const original = await storeOriginal(bytes, await plainPdf())
		const res = await sign(app, original.id, drawingPng({ ink: 0 }))
		expect(res.status).toBe(400)
		expect(tracked()).toEqual([
			expect.objectContaining({
				failed: true,
				error_category: 'empty_drawing',
				signature_pages: 0,
			}),
		])
		expect(await db.select().from(files).where(eq(files.workspaceId, workspaceId))).toHaveLength(1)
	})

	it('refuses an encrypted PDF and counts it as failed', async () => {
		const { app, bytes } = createApp()
		const original = await storeOriginal(bytes, await encryptedPdf())
		const res = await sign(app, original.id)
		expect(res.status).toBe(400)
		expect(tracked()).toEqual([
			expect.objectContaining({ failed: true, error_category: 'encrypted' }),
		])
	})

	it('refuses a PDF over 10 MB without reading it', async () => {
		const { app, bytes } = createApp()
		const original = await storeOriginal(bytes, await plainPdf(), { sizeBytes: 11 * 1024 * 1024 })
		const res = await sign(app, original.id)
		expect(res.status).toBe(413)
		expect(tracked()).toEqual([
			expect.objectContaining({ failed: true, error_category: 'too_large' }),
		])
	})

	it('counts a save that fails after Confirm as failed and leaves no file row', async () => {
		const { app, bytes } = createApp({ failPut: true })
		const original = await storeOriginal(bytes, await plainPdf())
		const res = await sign(app, original.id)
		expect(res.status).toBe(500)
		expect(tracked()).toEqual([
			expect.objectContaining({ failed: true, error_category: 'save_failed' }),
		])
		expect(await db.select().from(files).where(eq(files.workspaceId, workspaceId))).toHaveLength(1)
	})

	it('refuses a file that is not a PDF and a file that does not exist', async () => {
		const { app, bytes } = createApp()
		const text = await storeOriginal(bytes, Buffer.from('hello'), { mimeType: 'text/plain' })
		expect((await sign(app, text.id)).status).toBe(400)
		expect((await sign(app, randomUUID())).status).toBe(404)
		expect(tracked()).toEqual([])
	})

	it('reads the address from the socket, never from a forwarded header it cannot trust', async () => {
		const { app, bytes } = createApp()
		const original = await storeOriginal(bytes, await plainPdf())
		const res = await sign(app, original.id, drawingPng(), { 'X-Forwarded-For': '6.6.6.6' })
		const { id } = (await res.json()) as { id: string }
		const [event] = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, id), eq(events.action, 'signed')))
		// No socket address in this harness, so nothing is trusted and the header is ignored.
		expect((event?.data as { ip_address: string }).ip_address).toBe('unknown')
	})
})
