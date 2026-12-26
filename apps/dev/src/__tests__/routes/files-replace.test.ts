import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ViewerReadOnlyError } from '../../lib/workspace-auth'
import { buildFile, buildWorkspaceMember } from '../factories'
import { createImportTestApp } from '../setup'

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn(async () => {}),
}))

const { default: filesRoutes } = await import('../../routes/files')

const workspaceId = '00000000-0000-0000-0000-000000000001'
const headers = { 'X-Workspace-Id': workspaceId }
const CAP = 100_000

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

type TestApp = ReturnType<typeof createImportTestApp>

/** Storage that really consumes the streams it is given and really copies, so the replace is exercised end to end. */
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
	vi.mocked(storageProvider.copy).mockImplementation(async (from, to) => {
		const bytes = objects.get(from)
		if (!bytes) throw new Error('NoSuchKey')
		objects.set(to, Buffer.from(bytes))
	})
	vi.mocked(storageProvider.delete).mockImplementation(async (key) => {
		objects.delete(key)
	})
	return objects
}

/** A PUT whose body arrives as a stream in 64 KiB chunks, like a real upload. */
function replaceRequest(
	fileId: string,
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
	return new Request(`http://localhost/api/files/${fileId}/upload?${query}`, {
		method: 'PUT',
		headers: { ...headers, ...extraHeaders },
		body: stream,
		// @ts-expect-error Node's fetch needs this to send a stream body
		duplex: 'half',
	})
}

/** A stored file of `size` bytes, with its bytes already in storage. */
function storedFile(app: TestApp, objects: Map<string, Buffer>, size: number, mimeType: string) {
	const bytes = randomBytes(size)
	const file = buildFile({
		workspaceId,
		name: 'report.pdf',
		mimeType,
		sizeBytes: size,
		contentHash: sha256(bytes),
	})
	objects.set(file.storageKey, bytes)
	// The route reads the file, the caller's membership, then the file again under the row lock.
	app.mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })], [file]]
	return { file, bytes }
}

function leftoverTempObjects(objects: Map<string, Buffer>, storageKey: string) {
	return [...objects.keys()].filter((key) => key !== storageKey)
}

describe('PUT /api/files/:id/upload', () => {
	beforeEach(() => {
		vi.stubEnv('FRONTEND_URL', 'http://localhost:5173')
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})

	it('replaces the bytes through a temporary object and returns the new size and sha256', async () => {
		const app = createImportTestApp(filesRoutes, '/api/files')
		const objects = useMemoryStorage(app)
		const { file } = storedFile(app, objects, 60_000, 'application/pdf')
		const next = randomBytes(70_000)
		app.mockResults.update = [{ ...file, sizeBytes: next.length, contentHash: sha256(next) }]

		const res = await app.app.request(
			replaceRequest(
				file.id,
				`expected_sha256=${sha256(next)}&expected_size_bytes=${next.length}`,
				next,
			),
		)

		expect(res.status).toBe(200)
		const json = await res.json()
		expect(json).toMatchObject({ id: file.id, sizeBytes: next.length, sha256: sha256(next) })
		expect(json.content).toBeUndefined()
		expect(objects.get(file.storageKey)?.equals(next)).toBe(true)
		expect(leftoverTempObjects(objects, file.storageKey)).toEqual([])
		expect(app.storageProvider.copy).toHaveBeenCalledTimes(1)
		const [from, to] = vi.mocked(app.storageProvider.copy).mock.calls[0] as [string, string]
		expect(to).toBe(file.storageKey)
		expect(from.startsWith(`${file.storageKey}.upload-`)).toBe(true)
		const set = app.calls.updates.at(-1) as { sizeBytes: number; contentHash: string }
		expect(set).toMatchObject({ sizeBytes: next.length, contentHash: sha256(next) })
	})

	it('renames the file when name is given and keeps the type when mime_type is left out', async () => {
		const app = createImportTestApp(filesRoutes, '/api/files')
		const objects = useMemoryStorage(app)
		const { file } = storedFile(app, objects, 5_000, 'application/pdf')
		app.mockResults.update = [{ ...file, name: 'final.pdf' }]

		const res = await app.app.request(replaceRequest(file.id, 'name=final.pdf', randomBytes(5_000)))

		expect(res.status).toBe(200)
		const set = app.calls.updates.at(-1) as { name: string; mimeType: string }
		expect(set).toMatchObject({ name: 'final.pdf', mimeType: 'application/pdf' })
	})

	describe('overwrite guard', () => {
		it('returns 409 FILE_SHRINK_BLOCKED on a 98% shrink and keeps the old bytes', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const { file, bytes } = storedFile(app, objects, 81_920, 'image/png')

			const res = await app.app.request(replaceRequest(file.id, '', randomBytes(1_792)))

			expect(res.status).toBe(409)
			const json = await res.json()
			expect(json.error.code).toBe('FILE_SHRINK_BLOCKED')
			expect(json.error.message).toContain('allow_shrink=true')
			expect(objects.get(file.storageKey)?.equals(bytes)).toBe(true)
			expect(app.storageProvider.copy).not.toHaveBeenCalled()
			expect(leftoverTempObjects(objects, file.storageKey)).toEqual([])
			expect(app.calls.updates).toEqual([])
		})

		it('returns 200 on the same shrink with allow_shrink=true', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const { file } = storedFile(app, objects, 81_920, 'image/png')
			const next = randomBytes(1_792)
			app.mockResults.update = [{ ...file, sizeBytes: next.length }]

			const res = await app.app.request(replaceRequest(file.id, 'allow_shrink=true', next))

			expect(res.status).toBe(200)
			expect(objects.get(file.storageKey)?.equals(next)).toBe(true)
		})

		it('lets a small previous file shrink (under 4096 bytes)', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const { file } = storedFile(app, objects, 4_000, 'image/png')
			app.mockResults.update = [{ ...file, sizeBytes: 100 }]

			const res = await app.app.request(replaceRequest(file.id, '', randomBytes(100)))

			expect(res.status).toBe(200)
		})

		it('returns 422 SIZE_MISMATCH and keeps the old bytes', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const { file, bytes } = storedFile(app, objects, 10_000, 'application/pdf')

			const res = await app.app.request(
				replaceRequest(file.id, 'expected_size_bytes=10001', randomBytes(10_000)),
			)

			expect(res.status).toBe(422)
			expect((await res.json()).error.code).toBe('SIZE_MISMATCH')
			expect(objects.get(file.storageKey)?.equals(bytes)).toBe(true)
			expect(leftoverTempObjects(objects, file.storageKey)).toEqual([])
		})

		it('returns 422 CHECKSUM_MISMATCH and keeps the old bytes', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const { file, bytes } = storedFile(app, objects, 10_000, 'application/pdf')

			const res = await app.app.request(
				replaceRequest(file.id, `expected_sha256=${'0'.repeat(64)}`, randomBytes(10_000)),
			)

			expect(res.status).toBe(422)
			expect((await res.json()).error.code).toBe('CHECKSUM_MISMATCH')
			expect(objects.get(file.storageKey)?.equals(bytes)).toBe(true)
			expect(app.storageProvider.copy).not.toHaveBeenCalled()
		})
	})

	describe('access and request shape', () => {
		it('returns 404 for a file that does not exist', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(app)
			app.mockResults.selectQueue = [[]]

			const res = await app.app.request(replaceRequest(randomUUID(), '', Buffer.from('abc')))

			expect(res.status).toBe(404)
			expect(app.storageProvider.put).not.toHaveBeenCalled()
		})

		it('returns 403 for a non-member and stores nothing', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const file = buildFile({ workspaceId })
			app.mockResults.selectQueue = [[file], []]

			const res = await app.app.request(replaceRequest(file.id, '', Buffer.from('abc')))

			expect(res.status).toBe(403)
			expect(app.storageProvider.put).not.toHaveBeenCalled()
			expect(objects.size).toBe(0)
		})

		it('returns 403 for a viewer and stores nothing', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			// app-factory's onError is what turns ViewerReadOnlyError into a 403 in the real app.
			app.app.onError((err, c) =>
				err instanceof ViewerReadOnlyError
					? c.json({ error: { code: err.name } }, 403)
					: c.json({ error: { message: err.message } }, 500),
			)
			const objects = useMemoryStorage(app)
			const file = buildFile({ workspaceId })
			app.mockResults.selectQueue = [
				[file],
				[buildWorkspaceMember({ workspaceId, role: 'viewer' })],
			]

			const res = await app.app.request(replaceRequest(file.id, '', Buffer.from('abc')))

			expect(res.status).toBe(403)
			expect(objects.size).toBe(0)
		})

		it('returns 415 for multipart/form-data and points at --data-binary', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const { file } = storedFile(app, objects, 5_000, 'application/pdf')

			const res = await app.app.request(
				replaceRequest(file.id, '', Buffer.from('abc'), {
					'Content-Type': 'multipart/form-data; boundary=x',
				}),
			)

			expect(res.status).toBe(415)
			const json = await res.json()
			expect(json.error.code).toBe('UNSUPPORTED_MEDIA_TYPE')
			expect(json.error.message).toContain('--data-binary')
			expect(app.storageProvider.put).not.toHaveBeenCalled()
		})
	})

	describe('size cap', () => {
		beforeEach(() => {
			vi.stubEnv('UPLOAD_MAX_FILE_BYTES', String(CAP))
		})

		it('returns 413 at cap plus 1 byte with no Content-Length and keeps the old bytes', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const { file, bytes } = storedFile(app, objects, 50_000, 'application/zip')

			const res = await app.app.request(replaceRequest(file.id, '', Buffer.alloc(CAP + 1, 1)))

			expect(res.status).toBe(413)
			expect((await res.json()).error.code).toBe('FILE_TOO_LARGE')
			expect(objects.get(file.storageKey)?.equals(bytes)).toBe(true)
			expect(leftoverTempObjects(objects, file.storageKey)).toEqual([])
			expect(app.storageProvider.copy).not.toHaveBeenCalled()
		})

		it('returns 413 at once when Content-Length is over the cap', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const { file } = storedFile(app, objects, 50_000, 'application/zip')

			const res = await app.app.request(
				replaceRequest(file.id, '', Buffer.alloc(CAP + 1, 1), {
					'Content-Length': String(CAP + 1),
				}),
			)

			expect(res.status).toBe(413)
			expect(app.storageProvider.put).not.toHaveBeenCalled()
		})

		it('returns 413 when expected_size_bytes is over the cap', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const { file } = storedFile(app, objects, 50_000, 'application/zip')

			const res = await app.app.request(
				replaceRequest(file.id, `expected_size_bytes=${CAP + 1}`, Buffer.from('abc')),
			)

			expect(res.status).toBe(413)
			expect(app.storageProvider.put).not.toHaveBeenCalled()
		})

		it('accepts a body of exactly the cap', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const { file } = storedFile(app, objects, 50_000, 'application/zip')
			app.mockResults.update = [{ ...file, sizeBytes: CAP }]

			const res = await app.app.request(replaceRequest(file.id, '', Buffer.alloc(CAP, 1)))

			expect(res.status).toBe(200)
		})
	})

	it('keeps the old bytes and returns 500 when the copy fails, and removes the temporary object', async () => {
		const app = createImportTestApp(filesRoutes, '/api/files')
		const objects = useMemoryStorage(app)
		const { file, bytes } = storedFile(app, objects, 20_000, 'application/pdf')
		vi.mocked(app.storageProvider.copy).mockRejectedValue(new Error('storage down'))
		app.mockResults.update = [{ ...file }]

		const res = await app.app.request(replaceRequest(file.id, '', randomBytes(20_000)))

		expect(res.status).toBe(500)
		expect(objects.get(file.storageKey)?.equals(bytes)).toBe(true)
		expect(leftoverTempObjects(objects, file.storageKey)).toEqual([])
	})
})
