import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { capturePosthogEvent } from '../../lib/analytics/posthog'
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

function streamRequest(
	method: 'POST' | 'PUT',
	path: string,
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
	return new Request(`http://localhost/api/files${path}`, {
		method,
		headers: { ...headers, ...extraHeaders },
		body: stream,
		// @ts-expect-error Node's fetch needs this to send a stream body
		duplex: 'half',
	})
}

function integrityCaptures() {
	return vi
		.mocked(capturePosthogEvent)
		.mock.calls.filter(([event]) => event === 'file_write_integrity')
}

function lastProps() {
	return integrityCaptures().at(-1)?.[2] as Record<string, unknown>
}

/** A stored file of `size` bytes. The route reads the file, the caller's membership, then the file again under the lock. */
function storedFile(app: TestApp, objects: Map<string, Buffer>, size: number, mimeType: string) {
	const bytes = randomBytes(size)
	const file = buildFile({
		workspaceId,
		name: 'Report.PDF',
		mimeType,
		sizeBytes: size,
		contentHash: sha256(bytes),
	})
	objects.set(file.storageKey, bytes)
	app.mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })], [file]]
	return file
}

describe('file_write_integrity on the raw upload routes', () => {
	beforeEach(() => {
		vi.stubEnv('FRONTEND_URL', 'http://localhost:5173')
		vi.mocked(capturePosthogEvent).mockClear()
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})

	describe('POST /api/files/upload', () => {
		it('emits one written event with path upload and the stored size', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(app)
			const bytes = randomBytes(5_000)
			const row = buildFile({
				workspaceId,
				name: 'Cut.MP4',
				mimeType: 'video/mp4',
				sizeBytes: bytes.length,
				contentHash: sha256(bytes),
			})
			app.mockResults.insert = [row]

			const res = await app.app.request(
				streamRequest(
					'POST',
					`/upload?name=Cut.MP4&expected_size_bytes=${bytes.length}&expected_sha256=${sha256(bytes)}`,
					bytes,
				),
			)

			expect(res.status).toBe(201)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({
				outcome: 'written',
				op: 'create',
				path: 'upload',
				workspace_id: workspaceId,
				file_id: row.id,
				file_extension: 'mp4',
				mime_type: 'video/mp4',
				new_size_bytes: bytes.length,
				previous_size_bytes: null,
				declared_bytes: bytes.length,
				expected_sha_given: true,
				verified: true,
				error_class: null,
				http_status: 201,
			})
			// Streamed bodies carry no JSON content, so the inline-only fields stay empty.
			expect(lastProps()).toMatchObject({ received_chars: null, declared_encoding: null })
		})

		it('emits one rejected event with size_mismatch on a 422', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(app)

			const res = await app.app.request(
				streamRequest('POST', '/upload?name=cut.mp4&expected_size_bytes=999', randomBytes(100)),
			)

			expect(res.status).toBe(422)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({
				outcome: 'rejected',
				path: 'upload',
				error_class: 'size_mismatch',
				http_status: 422,
				new_size_bytes: null,
				declared_bytes: 999,
			})
		})

		it('emits one rejected event with checksum_mismatch on a 422', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(app)

			const res = await app.app.request(
				streamRequest(
					'POST',
					`/upload?name=cut.mp4&expected_sha256=${'b'.repeat(64)}`,
					randomBytes(100),
				),
			)

			expect(res.status).toBe(422)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({
				outcome: 'rejected',
				error_class: 'checksum_mismatch',
				expected_sha_given: true,
				verified: false,
			})
		})

		it('emits one rejected event with too_large on a 413', async () => {
			vi.stubEnv('UPLOAD_MAX_FILE_BYTES', String(CAP))
			const app = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(app)

			const res = await app.app.request(
				streamRequest('POST', '/upload?name=cut.mp4', Buffer.alloc(CAP + 1, 1)),
			)

			expect(res.status).toBe(413)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({
				outcome: 'rejected',
				error_class: 'too_large',
				http_status: 413,
			})
		})

		it('emits one rejected event for multipart/form-data (415)', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(app)

			const res = await app.app.request(
				streamRequest('POST', '/upload?name=cut.mp4', Buffer.from('abc'), {
					'Content-Type': 'multipart/form-data; boundary=x',
				}),
			)

			expect(res.status).toBe(415)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({
				outcome: 'rejected',
				path: 'upload',
				error_class: 'validation_other',
				http_status: 415,
			})
		})

		it('emits one rejected event when the query fails validation (422 or 400)', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(app)

			const res = await app.app.request(
				streamRequest('POST', '/upload?expected_size_bytes=1', Buffer.from('abc')),
			)

			expect(res.status).toBeGreaterThanOrEqual(400)
			expect(res.status).toBeLessThan(500)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({ outcome: 'rejected', path: 'upload' })
		})

		it('emits one failed event when storage fails', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(app)
			vi.mocked(app.storageProvider.put).mockRejectedValueOnce(new Error('S3 down'))

			const res = await app.app.request(
				streamRequest('POST', '/upload?name=cut.mp4', randomBytes(100)),
			)

			expect(res.status).toBe(500)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({
				outcome: 'failed',
				error_class: 'storage_put_failed',
				http_status: 500,
			})
		})
	})

	describe('PUT /api/files/:id/upload', () => {
		it('emits one written event with the previous and new size', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const file = storedFile(app, objects, 60_000, 'application/pdf')
			const next = randomBytes(70_000)
			app.mockResults.update = [{ ...file, sizeBytes: next.length, contentHash: sha256(next) }]

			const res = await app.app.request(
				streamRequest(
					'PUT',
					`/${file.id}/upload?expected_size_bytes=${next.length}&expected_sha256=${sha256(next)}`,
					next,
				),
			)

			expect(res.status).toBe(200)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({
				outcome: 'written',
				op: 'update',
				path: 'upload',
				workspace_id: workspaceId,
				file_id: file.id,
				file_extension: 'pdf',
				previous_size_bytes: 60_000,
				new_size_bytes: next.length,
				verified: true,
				shrink_overridden: false,
				error_class: null,
				http_status: 200,
			})
		})

		it('emits one rejected shrink_blocked event on a 98% shrink, with the previous size', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const file = storedFile(app, objects, 81_920, 'image/png')

			const res = await app.app.request(
				streamRequest('PUT', `/${file.id}/upload`, randomBytes(1_792)),
			)

			expect(res.status).toBe(409)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({
				outcome: 'rejected',
				op: 'update',
				path: 'upload',
				file_id: file.id,
				previous_size_bytes: 81_920,
				new_size_bytes: null,
				error_class: 'shrink_blocked',
				shrink_overridden: false,
				http_status: 409,
			})
		})

		it('marks shrink_overridden when allow_shrink let a blocked shrink through', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const file = storedFile(app, objects, 81_920, 'image/png')
			const next = randomBytes(1_792)
			app.mockResults.update = [{ ...file, sizeBytes: next.length }]

			const res = await app.app.request(
				streamRequest('PUT', `/${file.id}/upload?allow_shrink=true`, next),
			)

			expect(res.status).toBe(200)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({
				outcome: 'written',
				shrink_overridden: true,
				previous_size_bytes: 81_920,
				new_size_bytes: 1_792,
			})
		})

		it('emits one rejected event for 404 and one for 413', async () => {
			vi.stubEnv('UPLOAD_MAX_FILE_BYTES', String(CAP))
			const missing = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(missing)
			missing.mockResults.selectQueue = [[]]

			const notFound = await missing.app.request(
				streamRequest('PUT', `/${randomUUID()}/upload`, Buffer.from('abc')),
			)
			expect(notFound.status).toBe(404)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({ outcome: 'rejected', error_class: 'not_found' })

			vi.mocked(capturePosthogEvent).mockClear()
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const file = storedFile(app, objects, 50_000, 'application/zip')

			const tooLarge = await app.app.request(
				streamRequest('PUT', `/${file.id}/upload`, Buffer.alloc(CAP + 1, 1)),
			)
			expect(tooLarge.status).toBe(413)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({
				outcome: 'rejected',
				error_class: 'too_large',
				previous_size_bytes: 50_000,
			})
		})

		it('emits one rejected event for a non-member (403) and none of the file ids leak', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			useMemoryStorage(app)
			const file = buildFile({ workspaceId })
			app.mockResults.selectQueue = [[file], []]

			const res = await app.app.request(
				streamRequest('PUT', `/${file.id}/upload`, Buffer.from('abc')),
			)

			expect(res.status).toBe(403)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({ outcome: 'rejected', error_class: 'auth', file_id: null })
		})

		it('emits one failed event when the copy fails', async () => {
			const app = createImportTestApp(filesRoutes, '/api/files')
			const objects = useMemoryStorage(app)
			const file = storedFile(app, objects, 20_000, 'application/pdf')
			vi.mocked(app.storageProvider.copy).mockRejectedValue(new Error('storage down'))
			app.mockResults.update = [{ ...file }]

			const res = await app.app.request(
				streamRequest('PUT', `/${file.id}/upload`, randomBytes(20_000)),
			)

			expect(res.status).toBe(500)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({ outcome: 'failed', path: 'upload', http_status: 500 })
		})
	})
})
