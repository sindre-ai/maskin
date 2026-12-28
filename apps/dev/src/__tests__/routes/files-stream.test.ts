import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildFile, buildWorkspaceMember } from '../factories'
import { jsonGet } from '../helpers'
import { createImportTestApp } from '../setup'

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn(async () => {}),
}))

const { default: filesRoutes } = await import('../../routes/files')

const workspaceId = '00000000-0000-0000-0000-000000000001'
const MiB = 1024 * 1024
const headers = { 'X-Workspace-Id': workspaceId }
const CAP = 1000

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

type TestApp = ReturnType<typeof createImportTestApp>

/** Storage that really consumes the streams it is given, so byte counts and hashes are exercised. */
function useMemoryStorage({ storageProvider }: TestApp) {
	const objects = new Map<string, Buffer>()
	vi.mocked(storageProvider.put).mockImplementation(async (key, data) => {
		if (data instanceof Readable) {
			const chunks: Buffer[] = []
			for await (const chunk of data) chunks.push(chunk as Buffer)
			objects.set(key, Buffer.concat(chunks))
			return
		}
		objects.set(key, Buffer.from(data))
	})
	vi.mocked(storageProvider.delete).mockImplementation(async (key) => {
		objects.delete(key)
	})
	vi.mocked(storageProvider.getStream).mockImplementation(async (key) => {
		const bytes = objects.get(key)
		if (!bytes) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' })
		return Readable.from([bytes])
	})
	return objects
}

/** A request whose body arrives as a stream in 64 KiB chunks, like a real upload. */
function uploadRequest(
	query: string,
	body: Buffer,
	extraHeaders: Record<string, string> = {},
): Request {
	let offset = 0
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (offset >= body.length) return controller.close()
			controller.enqueue(body.subarray(offset, offset + 65536))
			offset += 65536
		},
	})
	return new Request(`http://localhost/api/files/upload?${query}`, {
		method: 'POST',
		headers: { ...headers, ...extraHeaders },
		body: stream,
		// @ts-expect-error Node's fetch needs this to send a stream body
		duplex: 'half',
	})
}

function fileRow(overrides?: Record<string, unknown>) {
	return buildFile({ workspaceId, contentHash: null, ...overrides })
}

function wroteFileRow(app: TestApp) {
	return app.calls.inserts.some((v) => (v as { storageKey?: string }).storageKey !== undefined)
}

describe('Streaming file routes', () => {
	beforeEach(() => {
		vi.stubEnv('FRONTEND_URL', 'http://localhost:5173')
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})

	describe('POST /api/files/upload', () => {
		it('stores a 12 MB body, counts it and returns its sha256', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const bytes = randomBytes(12 * MiB)
			app.mockResults.insert = [fileRow({ name: 'cut.mp4' })]
			const hash = sha256(bytes)

			const res = await app.app.request(
				uploadRequest(
					`name=cut.mp4&expected_sha256=${hash}&expected_size_bytes=${bytes.length}`,
					bytes,
				),
			)

			expect(res.status).toBe(201)
			const json = await res.json()
			expect(json).toMatchObject({
				name: 'cut.mp4',
				mimeType: 'video/mp4',
				sizeBytes: bytes.length,
				sha256: hash,
				warnings: [],
			})
			expect(json.content).toBeUndefined()
			const inserted = app.calls.inserts.find(
				(v) => (v as { storageKey?: string }).storageKey !== undefined,
			) as { storageKey: string; contentHash: string; sizeBytes: number; mimeType: string }
			expect(inserted.contentHash).toBe(hash)
			expect(inserted.sizeBytes).toBe(bytes.length)
			expect(inserted.mimeType).toBe('video/mp4')
			expect(objects.get(inserted.storageKey)?.equals(bytes)).toBe(true)
		})

		it('uses mime_type over the extension and ignores the request Content-Type', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(app)
			app.mockResults.insert = [fileRow()]

			const res = await app.app.request(
				uploadRequest('name=data.bin&mime_type=application/x-custom', Buffer.from('abc'), {
					'Content-Type': 'application/x-www-form-urlencoded',
				}),
			)

			expect(res.status).toBe(201)
			const inserted = app.calls.inserts.find(
				(v) => (v as { storageKey?: string }).storageKey !== undefined,
			) as { mimeType: string }
			expect(inserted.mimeType).toBe('application/x-custom')
		})

		it('returns 400 for an unknown extension without mime_type', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(app)

			const res = await app.app.request(uploadRequest('name=data.xyz', Buffer.from('abc')))

			expect(res.status).toBe(400)
			expect((await res.json()).error.message).toContain('mime_type')
			expect(app.storageProvider.put).not.toHaveBeenCalled()
		})

		it('returns 415 for multipart/form-data and points at --data-binary', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(app)

			const res = await app.app.request(
				uploadRequest('name=a.txt', Buffer.from('abc'), {
					'Content-Type': 'multipart/form-data; boundary=x',
				}),
			)

			expect(res.status).toBe(415)
			const json = await res.json()
			expect(json.error.code).toBe('UNSUPPORTED_MEDIA_TYPE')
			expect(json.error.message).toContain('--data-binary')
			expect(app.storageProvider.put).not.toHaveBeenCalled()
		})

		describe('size cap', () => {
			beforeEach(() => {
				vi.stubEnv('UPLOAD_MAX_FILE_BYTES', String(CAP))
			})

			it('accepts a body of exactly the cap', async () => {
				const app = createImportTestApp(filesRoutes, '/api/files')
				useMemoryStorage(app)
				app.mockResults.insert = [fileRow()]

				const res = await app.app.request(uploadRequest('name=a.txt', Buffer.alloc(CAP, 1)))

				expect(res.status).toBe(201)
			})

			it('returns 413 at cap plus 1 byte with no Content-Length, keeps no object and no row', async () => {
				const app = createImportTestApp(filesRoutes, '/api/files')
				const objects = useMemoryStorage(app)

				const res = await app.app.request(uploadRequest('name=a.txt', Buffer.alloc(CAP + 1, 1)))

				expect(res.status).toBe(413)
				expect((await res.json()).error.code).toBe('FILE_TOO_LARGE')
				expect(objects.size).toBe(0)
				expect(app.storageProvider.delete).toHaveBeenCalled()
				expect(wroteFileRow(app)).toBe(false)
			})

			it('returns 413 at cap plus 1 byte when Content-Length says so', async () => {
				const app = createImportTestApp(filesRoutes, '/api/files')
				const objects = useMemoryStorage(app)

				const res = await app.app.request(
					uploadRequest('name=a.txt', Buffer.alloc(CAP + 1, 1), {
						'Content-Length': String(CAP + 1),
					}),
				)

				expect(res.status).toBe(413)
				expect(objects.size).toBe(0)
				expect(wroteFileRow(app)).toBe(false)
			})

			it('returns 413 when Content-Length is falsely small', async () => {
				const app = createImportTestApp(filesRoutes, '/api/files')
				const objects = useMemoryStorage(app)

				const res = await app.app.request(
					uploadRequest('name=a.txt', Buffer.alloc(CAP * 5, 1), { 'Content-Length': '10' }),
				)

				expect(res.status).toBe(413)
				expect((await res.json()).error.code).toBe('FILE_TOO_LARGE')
				expect(objects.size).toBe(0)
				expect(wroteFileRow(app)).toBe(false)
			})

			it('returns 413 before reading when expected_size_bytes is over the cap', async () => {
				const app = createImportTestApp(filesRoutes, '/api/files')
				useMemoryStorage(app)

				const res = await app.app.request(
					uploadRequest(`name=a.txt&expected_size_bytes=${CAP + 1}`, Buffer.from('abc')),
				)

				expect(res.status).toBe(413)
				expect(app.storageProvider.put).not.toHaveBeenCalled()
			})
		})

		it('returns 422 on a size mismatch, deletes the object and inserts no row', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)

			const res = await app.app.request(
				uploadRequest('name=a.txt&expected_size_bytes=10', Buffer.from('abc')),
			)

			expect(res.status).toBe(422)
			const json = await res.json()
			expect(json.error.details[0]).toMatchObject({
				field: 'expected_size_bytes',
				expected: '10',
				received: '3',
			})
			expect(objects.size).toBe(0)
			expect(wroteFileRow(app)).toBe(false)
		})

		it('returns 422 on a checksum mismatch, deletes the object and inserts no row', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)

			const res = await app.app.request(
				uploadRequest(`name=a.txt&expected_sha256=${'0'.repeat(64)}`, Buffer.from('abc')),
			)

			expect(res.status).toBe(422)
			expect((await res.json()).error.details[0].field).toBe('expected_sha256')
			expect(objects.size).toBe(0)
			expect(app.storageProvider.delete).toHaveBeenCalled()
			expect(wroteFileRow(app)).toBe(false)
		})

		it('leaves no object and no row when the body stream fails midway', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			let sent = false
			const broken = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (sent) return controller.error(new Error('connection reset'))
					sent = true
					controller.enqueue(new Uint8Array(1000))
				},
			})

			const res = await app.app.request(
				new Request('http://localhost/api/files/upload?name=a.txt', {
					method: 'POST',
					headers,
					body: broken,
					// @ts-expect-error Node's fetch needs this to send a stream body
					duplex: 'half',
				}),
			)

			expect(res.status).toBe(500)
			expect(objects.size).toBe(0)
			expect(app.storageProvider.delete).toHaveBeenCalled()
			expect(wroteFileRow(app)).toBe(false)
		})

		it('returns 400 and keeps nothing when the body ends before its Content-Length', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)

			const res = await app.app.request(
				uploadRequest('name=a.txt', Buffer.alloc(50, 1), { 'Content-Length': '100' }),
			)

			expect(res.status).toBe(400)
			expect(objects.size).toBe(0)
			expect(wroteFileRow(app)).toBe(false)
		})

		it('removes the object when the file row cannot be inserted', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			app.mockResults.insertError = new Error('db down')

			const res = await app.app.request(uploadRequest('name=a.txt', Buffer.from('abc')))

			expect(res.status).toBe(500)
			expect(objects.size).toBe(0)
		})
	})

	describe('GET /api/files/:id/raw', () => {
		it('streams a 12 MB file byte for byte with its headers', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const bytes = randomBytes(12 * MiB)
			const hash = sha256(bytes)
			const file = fileRow({
				name: 'cut final.mp4',
				mimeType: 'video/mp4',
				sizeBytes: bytes.length,
				contentHash: hash,
			})
			objects.set(file.storageKey, bytes)
			app.mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })]]

			const res = await app.app.request(jsonGet(`/api/files/${file.id}/raw`, headers))

			expect(res.status).toBe(200)
			expect(res.headers.get('content-type')).toBe('video/mp4')
			expect(res.headers.get('content-length')).toBe(String(bytes.length))
			expect(res.headers.get('content-disposition')).toBe(
				"attachment; filename*=UTF-8''cut%20final.mp4",
			)
			expect(res.headers.get('x-content-type-options')).toBe('nosniff')
			expect(res.headers.get('etag')).toBe(`"${hash}"`)
			const body = Buffer.from(await res.arrayBuffer())
			expect(sha256(body)).toBe(hash)
			expect(body.equals(bytes)).toBe(true)
			expect(app.storageProvider.get).not.toHaveBeenCalled()
		})

		it('sends no ETag for a file nobody has hashed yet', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const file = fileRow({ sizeBytes: 3, mimeType: 'text/plain' })
			objects.set(file.storageKey, Buffer.from('abc'))
			app.mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })]]

			const res = await app.app.request(jsonGet(`/api/files/${file.id}/raw`, headers))

			expect(res.status).toBe(200)
			expect(res.headers.get('etag')).toBeNull()
		})

		it('returns 403 for a non-member', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(app)
			const file = fileRow()
			app.mockResults.selectQueue = [[file], []]

			const res = await app.app.request(jsonGet(`/api/files/${file.id}/raw`, headers))

			expect(res.status).toBe(403)
			expect(app.storageProvider.getStream).not.toHaveBeenCalled()
		})

		it('returns 404 for a missing file', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(app)
			app.mockResults.selectQueue = [[]]

			const res = await app.app.request(jsonGet(`/api/files/${randomUUID()}/raw`, headers))

			expect(res.status).toBe(404)
		})
	})

	describe('GET /api/files/:id inline cutoff', () => {
		it('returns content for a 9 MB file', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const file = fileRow({ mimeType: 'application/pdf', sizeBytes: 9 * MiB })
			vi.mocked(app.storageProvider.get).mockResolvedValue(Buffer.from('%PDF'))
			app.mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })]]

			const res = await app.app.request(jsonGet(`/api/files/${file.id}`))

			expect(res.status).toBe(200)
			const json = await res.json()
			expect(json.content).toBe(Buffer.from('%PDF').toString('base64'))
			expect(json.contentOmitted).toBeUndefined()
		})

		it('omits content for an 11 MB file and points at the raw route', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const hash = 'a'.repeat(64)
			const file = fileRow({
				mimeType: 'application/pdf',
				sizeBytes: 11 * MiB,
				contentHash: hash,
			})
			app.mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })]]

			const res = await app.app.request(jsonGet(`/api/files/${file.id}`))

			expect(res.status).toBe(200)
			const json = await res.json()
			expect(json).toMatchObject({
				content: '',
				contentOmitted: true,
				sizeBytes: 11 * MiB,
				contentHash: hash,
				rawUrl: `/api/files/${file.id}/raw`,
			})
			expect(app.storageProvider.get).not.toHaveBeenCalled()
		})
	})
})
