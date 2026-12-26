import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { capturePosthogEvent } from '../../lib/analytics/posthog'
import { sha256Hex } from '../../lib/file-save'
import { buildCreateFileBody, buildFile, buildWorkspaceMember } from '../factories'
import { jsonDelete, jsonGet, jsonRequest } from '../helpers'
import { createImportTestApp } from '../setup'

// The server-side capture is asserted at this boundary: what reaches PostHog is
// what the route decided, not what the request body asked for.
vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn(async () => {}),
}))

function fileSavedCaptures() {
	return vi.mocked(capturePosthogEvent).mock.calls.filter(([event]) => event === 'file_saved')
}

const { default: filesRoutes } = await import('../../routes/files')

const workspaceId = '00000000-0000-0000-0000-000000000001'

function authedHeaders() {
	return { 'X-Workspace-Id': workspaceId }
}

describe('Files Routes', () => {
	beforeEach(() => {
		// Routes read FRONTEND_URL for the returned `url` field. Pin it so
		// assertions don't depend on dev defaults or leak between tests.
		// vi.stubEnv handles both set and unset cleanly — plain
		// `process.env.X = undefined` would coerce to the string 'undefined'.
		vi.stubEnv('FRONTEND_URL', 'http://localhost:5173')
		vi.mocked(capturePosthogEvent).mockClear()
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})

	describe('POST /api/files', () => {
		it('returns 201, inserts a row, writes to storage, and emits a created event', async () => {
			const { app, mockResults, calls, storageProvider } = createImportTestApp(
				filesRoutes,
				'/api/files',
			)
			const body = buildCreateFileBody()
			const inserted = buildFile({ workspaceId, name: body.name, mimeType: body.mime_type })
			mockResults.insertQueue = [[inserted], [{ id: 'evt-1' }]]

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(201)
			const json = await res.json()
			expect(json.id).toBe(inserted.id)
			expect(json.name).toBe(inserted.name)
			expect(json.content).toBe(body.content)
			expect(json.url).toBe(`http://localhost:5173/${workspaceId}/files/${inserted.id}`)
			expect(json.downloadUrl).toBeUndefined()
			expect(storageProvider.put).toHaveBeenCalledTimes(1)

			// First insert is the file row, second is the audit event.
			const fileInsert = calls.inserts[0] as Record<string, unknown>
			expect(fileInsert.workspaceId).toBe(workspaceId)
			expect(fileInsert.mimeType).toBe(body.mime_type)
			const eventInsert = calls.inserts[1] as Record<string, unknown>
			expect(eventInsert.entityType).toBe('file')
			expect(eventInsert.action).toBe('created')
			// Audit event must NOT echo the content (PG NOTIFY 8KB cap).
			expect((eventInsert.data as Record<string, unknown>).content).toBeUndefined()
		})

		it('warns, naming the URL, when saved HTML loads an outside script', async () => {
			const { app, mockResults } = createImportTestApp(filesRoutes, '/api/files')
			const body = buildCreateFileBody({
				name: 'proto.html',
				mime_type: 'text/html',
				content: '<html><head><script src="https://cdn.tailwindcss.com"></script></head></html>',
			})
			mockResults.insertQueue = [
				[buildFile({ workspaceId, name: body.name, mimeType: 'text/html' })],
				[{ id: 'evt-1' }],
			]

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(201)
			const json = await res.json()
			expect(json.warning).toContain('https://cdn.tailwindcss.com')
			expect(json.warning).toContain('viewer-safe-html')
		})

		it('returns no warning when saved HTML is self-contained', async () => {
			const { app, mockResults } = createImportTestApp(filesRoutes, '/api/files')
			const body = buildCreateFileBody({
				name: 'clean.html',
				mime_type: 'text/html',
				content:
					'<html><head><style>body{margin:0}</style></head><body><a href="https://example.com">link</a></body></html>',
			})
			mockResults.insertQueue = [
				[buildFile({ workspaceId, name: body.name, mimeType: 'text/html' })],
				[{ id: 'evt-1' }],
			]

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(201)
			expect((await res.json()).warning).toBeUndefined()
		})

		it('warns when saved HTML uses localStorage', async () => {
			const { app, mockResults } = createImportTestApp(filesRoutes, '/api/files')
			const body = buildCreateFileBody({
				name: 'store.html',
				mime_type: 'text/html',
				content: '<script>localStorage.setItem("a", "b")</script>',
			})
			mockResults.insertQueue = [
				[buildFile({ workspaceId, name: body.name, mimeType: 'text/html' })],
				[{ id: 'evt-1' }],
			]

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(201)
			expect((await res.json()).warning).toContain('localStorage')
		})

		it('mints absolute URLs from FRONTEND_URL', async () => {
			vi.stubEnv('FRONTEND_URL', 'https://app.example.com')
			const { app, mockResults } = createImportTestApp(filesRoutes, '/api/files')
			const body = buildCreateFileBody()
			const inserted = buildFile({ workspaceId, name: body.name, mimeType: body.mime_type })
			mockResults.insertQueue = [[inserted], [{ id: 'evt-1' }]]

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(201)
			const json = await res.json()
			expect(json.url).toBe(`https://app.example.com/${workspaceId}/files/${inserted.id}`)
		})

		it('returns 500 in production when FRONTEND_URL is unset, before any side effects', async () => {
			vi.stubEnv('NODE_ENV', 'production')
			vi.stubEnv('FRONTEND_URL', '')
			const { app, calls, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const body = buildCreateFileBody()

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(500)
			// No row should have been inserted and no bytes written — env
			// validation must run before any side effects so a retry doesn't
			// create orphan rows / objects.
			expect(calls.inserts).toHaveLength(0)
			expect(storageProvider.put).not.toHaveBeenCalled()
		})

		it('returns 500 when S3 put fails (row is compensated)', async () => {
			const { app, mockResults, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const body = buildCreateFileBody()
			const inserted = buildFile({ workspaceId, name: body.name, mimeType: body.mime_type })
			mockResults.insertQueue = [[inserted]]
			vi.mocked(storageProvider.put).mockRejectedValueOnce(new Error('S3 down'))

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(500)
		})

		it('returns 400 on invalid base64 content when encoding=base64', async () => {
			const { app } = createImportTestApp(filesRoutes, '/api/files')
			const body = {
				...buildCreateFileBody(),
				content: 'not base64!!',
				encoding: 'base64' as const,
			}

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(400)
		})

		it('returns 400 when base64 content exceeds 10MB', async () => {
			const { app } = createImportTestApp(filesRoutes, '/api/files')
			const oversized = Buffer.alloc(11 * 1024 * 1024).toString('base64')
			const body = { ...buildCreateFileBody(), content: oversized, encoding: 'base64' as const }

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			// The test OpenAPIHono has no defaultHook, so zod validation failures
			// surface as 500 instead of the 400 the production app returns. We
			// only care that the upload was rejected and never reached the
			// storage layer.
			expect([400, 500]).toContain(res.status)
			expect(res.status).not.toBe(201)
		})

		it('returns 400 when utf8 content exceeds 10MB', async () => {
			const { app } = createImportTestApp(filesRoutes, '/api/files')
			const oversized = 'a'.repeat(11 * 1024 * 1024)
			const body = { ...buildCreateFileBody(), content: oversized }

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect([400, 500]).toContain(res.status)
			expect(res.status).not.toBe(201)
		})

		it('accepts base64 content with a binary MIME type', async () => {
			const { app, mockResults, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
			const body = {
				...buildCreateFileBody(),
				name: 'logo.png',
				mime_type: 'image/png',
				content: pngBytes.toString('base64'),
				encoding: 'base64' as const,
			}
			const inserted = buildFile({ workspaceId, name: body.name, mimeType: body.mime_type })
			mockResults.insertQueue = [[inserted], [{ id: 'evt-1' }]]

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(201)
			const json = await res.json()
			// Binary MIME → response echoes base64-encoded bytes.
			expect(json.encoding).toBe('base64')
			expect(json.content).toBe(pngBytes.toString('base64'))
			const putCall = vi.mocked(storageProvider.put).mock.calls[0]
			expect(putCall?.[1]).toEqual(pngBytes)
		})

		it('accepts a video above the general 10MB cap', async () => {
			const { app, mockResults, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const video = Buffer.alloc(20 * 1024 * 1024)
			const body = {
				...buildCreateFileBody(),
				name: 'clip.mp4',
				mime_type: 'video/mp4',
				content: video.toString('base64'),
				encoding: 'base64' as const,
			}
			const inserted = buildFile({ workspaceId, name: body.name, mimeType: body.mime_type })
			mockResults.insertQueue = [[inserted], [{ id: 'evt-1' }]]

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(201)
			expect(vi.mocked(storageProvider.put).mock.calls[0]?.[1]).toHaveLength(video.byteLength)
		})

		it('rejects a video above the 50MB video cap', async () => {
			const { app, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const body = {
				...buildCreateFileBody(),
				name: 'clip.mp4',
				mime_type: 'video/mp4',
				content: Buffer.alloc(51 * 1024 * 1024).toString('base64'),
				encoding: 'base64' as const,
			}

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect([400, 500]).toContain(res.status)
			expect(res.status).not.toBe(201)
			expect(storageProvider.put).not.toHaveBeenCalled()
		})

		it('returns 400 on invalid MIME type', async () => {
			const { app } = createImportTestApp(filesRoutes, '/api/files')
			const body = { ...buildCreateFileBody(), mime_type: 'notamimetype' }

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(400)
		})
	})

	describe('GET /api/files', () => {
		it('returns 200 with the list ordered by created_at desc', async () => {
			const { app, mockResults } = createImportTestApp(filesRoutes, '/api/files')
			const a = buildFile({ workspaceId, name: 'a.md' })
			const b = buildFile({ workspaceId, name: 'b.md' })
			mockResults.selectQueue = [[a, b]]

			const res = await app.request(jsonGet('/api/files', authedHeaders()))

			expect(res.status).toBe(200)
			const json = await res.json()
			expect(json).toHaveLength(2)
			expect(json[0].name).toBe('a.md')
		})
	})

	describe('GET /api/files/:id', () => {
		it('returns 200 with utf8 content for text MIME types', async () => {
			const { app, mockResults, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const file = buildFile({ workspaceId, mimeType: 'text/markdown' })
			const bytes = Buffer.from('# Hello')
			vi.mocked(storageProvider.get).mockResolvedValue(bytes)
			mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })]]

			const res = await app.request(jsonGet(`/api/files/${file.id}`))

			expect(res.status).toBe(200)
			const json = await res.json()
			expect(json.encoding).toBe('utf8')
			expect(json.content).toBe('# Hello')
			expect(storageProvider.get).toHaveBeenCalledWith(file.storageKey)
		})

		it('returns 200 with base64 content for binary MIME types', async () => {
			const { app, mockResults, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const file = buildFile({ workspaceId, mimeType: 'image/png' })
			const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
			vi.mocked(storageProvider.get).mockResolvedValue(bytes)
			mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })]]

			const res = await app.request(jsonGet(`/api/files/${file.id}`))

			expect(res.status).toBe(200)
			const json = await res.json()
			expect(json.encoding).toBe('base64')
			expect(json.content).toBe(bytes.toString('base64'))
		})

		it('returns 404 when file does not exist', async () => {
			const { app, mockResults } = createImportTestApp(filesRoutes, '/api/files')
			mockResults.selectQueue = [[]]

			const res = await app.request(
				jsonGet(`/api/files/${'1'.repeat(8)}-1111-1111-1111-111111111111`),
			)

			expect(res.status).toBe(404)
		})

		it('returns 404 when caller is not a workspace member', async () => {
			const { app, mockResults } = createImportTestApp(filesRoutes, '/api/files')
			const file = buildFile({ workspaceId })
			mockResults.selectQueue = [[file], []] // no member row

			const res = await app.request(jsonGet(`/api/files/${file.id}`))

			expect(res.status).toBe(404)
		})
	})

	describe('PATCH /api/files/:id', () => {
		it('updates name without re-uploading when content is unchanged', async () => {
			const { app, mockResults, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const file = buildFile({ workspaceId, name: 'old.md' })
			const updated = { ...file, name: 'new.md' }
			vi.mocked(storageProvider.get).mockResolvedValue(Buffer.from('# Hello'))
			mockResults.selectQueue = [
				[file], // first select: existing
				[buildWorkspaceMember({ workspaceId })], // membership
				[file], // re-select FOR UPDATE inside tx
			]
			mockResults.updateQueue = [[updated]]

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, { name: 'new.md' }),
			)

			expect(res.status).toBe(200)
			expect(storageProvider.put).not.toHaveBeenCalled()
			expect(storageProvider.get).toHaveBeenCalledTimes(1) // for the response only
		})

		it('re-uploads when content changes (utf8 default)', async () => {
			const { app, mockResults, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const file = buildFile({ workspaceId, mimeType: 'text/markdown' })
			mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })], [file]]
			mockResults.updateQueue = [[file]]

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, { content: '# Updated' }),
			)

			expect(res.status).toBe(200)
			expect(storageProvider.put).toHaveBeenCalledTimes(1)
			const putCall = vi.mocked(storageProvider.put).mock.calls[0]
			expect(putCall?.[1]).toEqual(Buffer.from('# Updated', 'utf8'))
		})

		it('warns when updated HTML content loads an outside stylesheet', async () => {
			const { app, mockResults } = createImportTestApp(filesRoutes, '/api/files')
			const file = buildFile({ workspaceId, mimeType: 'text/html' })
			mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })], [file]]
			mockResults.updateQueue = [[file]]

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, {
					content: '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">',
				}),
			)

			expect(res.status).toBe(200)
			expect((await res.json()).warning).toContain('https://fonts.googleapis.com/css2?family=Inter')
		})

		it('persists annotations without re-uploading bytes', async () => {
			const { app, mockResults, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const file = buildFile({ workspaceId, mimeType: 'text/html' })
			const annotations = [
				{
					id: 'a1',
					pinNumber: 1,
					selector: 'div.card-title',
					bounds: { x: 0.05, y: 0.35, w: 0.27, h: 0.06 },
					comment: 'this is also not good',
					position: { x: 0.19, y: 0.38 },
				},
			]
			const updated = { ...file, annotations }
			vi.mocked(storageProvider.get).mockResolvedValue(Buffer.from('<h1>hi</h1>'))
			mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })], [file]]
			mockResults.updateQueue = [[updated]]

			const res = await app.request(jsonRequest('PATCH', `/api/files/${file.id}`, { annotations }))

			expect(res.status).toBe(200)
			expect(storageProvider.put).not.toHaveBeenCalled()
			const body = (await res.json()) as { annotations: typeof annotations }
			expect(body.annotations).toEqual(annotations)
		})

		it('re-uploads when content changes (explicit base64 encoding)', async () => {
			const { app, mockResults, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const file = buildFile({ workspaceId, mimeType: 'image/png' })
			const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
			mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })], [file]]
			mockResults.updateQueue = [[file]]

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, {
					content: bytes.toString('base64'),
					encoding: 'base64',
				}),
			)

			expect(res.status).toBe(200)
			expect(storageProvider.put).toHaveBeenCalledTimes(1)
			const putCall = vi.mocked(storageProvider.put).mock.calls[0]
			expect(putCall?.[1]).toEqual(bytes)
		})
	})

	describe('DELETE /api/files/:id', () => {
		it('returns 200, keeps the stored bytes for the trash window, and emits a deleted event', async () => {
			const { app, mockResults, calls, storageProvider } = createImportTestApp(
				filesRoutes,
				'/api/files',
			)
			const file = buildFile({ workspaceId })
			mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })]]

			const res = await app.request(jsonDelete(`/api/files/${file.id}`))

			expect(res.status).toBe(200)
			// The bytes stay until the trash purge job removes them after 30 days, so a
			// restore can point the re-inserted row back at them.
			expect(storageProvider.delete).not.toHaveBeenCalled()
			const eventInsert = calls.inserts.at(-1) as Record<string, unknown>
			expect(eventInsert.entityType).toBe('file')
			expect(eventInsert.action).toBe('deleted')
		})

		it('returns 404 when caller is not a workspace member', async () => {
			const { app, mockResults, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const file = buildFile({ workspaceId })
			mockResults.selectQueue = [[file], []]

			const res = await app.request(jsonDelete(`/api/files/${file.id}`))

			expect(res.status).toBe(404)
			expect(storageProvider.delete).not.toHaveBeenCalled()
		})
	})

	describe('content hash and version check', () => {
		const oldBytes = Buffer.from('# Old\n')
		const stale = sha256Hex(Buffer.from('# What the editor loaded\n'))

		function patchSetup(fileOverrides: Record<string, unknown> = {}) {
			const setup = createImportTestApp(filesRoutes, '/api/files')
			const file = buildFile({
				workspaceId,
				mimeType: 'text/markdown',
				contentHash: sha256Hex(oldBytes),
				...fileOverrides,
			})
			vi.mocked(setup.storageProvider.get).mockResolvedValue(oldBytes)
			setup.mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })], [file]]
			setup.mockResults.updateQueue = [[file]]
			return { ...setup, file }
		}

		it('stores the content hash when a file is created', async () => {
			const { app, mockResults, calls } = createImportTestApp(filesRoutes, '/api/files')
			const body = buildCreateFileBody()
			mockResults.insertQueue = [
				[buildFile({ workspaceId, name: body.name, mimeType: body.mime_type })],
				[{ id: 'evt-1' }],
			]

			await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			const fileInsert = calls.inserts[0] as Record<string, unknown>
			expect(fileInsert.contentHash).toBe(sha256Hex(Buffer.from(body.content, 'utf8')))
		})

		it('returns the current content hash on GET', async () => {
			const { app, mockResults, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const file = buildFile({ workspaceId, contentHash: sha256Hex(oldBytes) })
			vi.mocked(storageProvider.get).mockResolvedValue(oldBytes)
			mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })]]

			const res = await app.request(jsonGet(`/api/files/${file.id}`))

			expect((await res.json()).contentHash).toBe(sha256Hex(oldBytes))
		})

		it('hashes a row without a stored hash from its bytes and writes the hash back', async () => {
			const { app, mockResults, storageProvider, calls } = createImportTestApp(
				filesRoutes,
				'/api/files',
			)
			const file = buildFile({ workspaceId, contentHash: null })
			vi.mocked(storageProvider.get).mockResolvedValue(oldBytes)
			mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })]]

			const res = await app.request(jsonGet(`/api/files/${file.id}`))

			expect(res.status).toBe(200)
			expect((await res.json()).contentHash).toBe(sha256Hex(oldBytes))
			expect(calls.updates).toEqual([{ contentHash: sha256Hex(oldBytes) }])
		})

		it('returns 409 with the current hash for a stale if_match and writes nothing', async () => {
			const { app, file, storageProvider, calls } = patchSetup()

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, { content: '# Mine\n', if_match: stale }),
			)

			expect(res.status).toBe(409)
			const json = await res.json()
			expect(json.error.code).toBe('CONFLICT')
			expect(json.currentHash).toBe(sha256Hex(oldBytes))
			expect(storageProvider.put).not.toHaveBeenCalled()
			expect(calls.updates).toHaveLength(0)
			expect(fileSavedCaptures()).toHaveLength(0)
		})

		it('saves when if_match matches and stores the new content hash', async () => {
			const { app, file, storageProvider, calls } = patchSetup()

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, {
					content: '# Mine\n',
					if_match: sha256Hex(oldBytes),
				}),
			)

			expect(res.status).toBe(200)
			expect(storageProvider.put).toHaveBeenCalledTimes(1)
			expect(calls.updates[0]).toMatchObject({ contentHash: sha256Hex(Buffer.from('# Mine\n')) })
		})

		it('still saves a PATCH without if_match', async () => {
			const { app, file, storageProvider } = patchSetup()

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, { content: '# Mine\n' }),
			)

			expect(res.status).toBe(200)
			expect(storageProvider.put).toHaveBeenCalledTimes(1)
		})

		it('returns 400 for a malformed if_match', async () => {
			const { app, file } = patchSetup()

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, { content: 'x', if_match: 'not-a-hash' }),
			)

			expect(res.status).toBe(400)
		})

		it('returns 400 when if_match is the only field', async () => {
			const { app, file } = patchSetup()

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, { if_match: sha256Hex(oldBytes) }),
			)

			expect(res.status).toBe(400)
		})

		it('returns 503 with Retry-After when the row lock wait times out', async () => {
			const { app, file, mockResults, storageProvider } = patchSetup()
			mockResults.selectErrorQueue = [
				undefined,
				undefined,
				Object.assign(new Error('lock timeout'), { code: '55P03' }),
			]

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, { content: '# Mine\n' }),
			)

			expect(res.status).toBe(503)
			expect(res.headers.get('Retry-After')).toBe('1')
			expect(storageProvider.put).not.toHaveBeenCalled()
		})

		it('returns 500 and sends no event when the upload fails', async () => {
			const { app, file, storageProvider } = patchSetup()
			vi.mocked(storageProvider.put).mockRejectedValueOnce(new Error('S3 down'))

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, { content: '# Mine\n' }),
			)

			expect(res.status).toBe(500)
			expect(fileSavedCaptures()).toHaveLength(0)
		})
	})

	describe('file write guard', () => {
		const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
		const pngEnd = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])
		// A whole PNG-shaped file of 80 KB, and the same file cut to 1,792 bytes (the real incident).
		const wholePng = Buffer.concat([pngSignature, Buffer.alloc(81_920 - 20, 7), pngEnd])
		const cutPng = wholePng.subarray(0, 1792)

		function guardSetup() {
			const setup = createImportTestApp(filesRoutes, '/api/files')
			const file = buildFile({
				workspaceId,
				mimeType: 'image/png',
				sizeBytes: wholePng.byteLength,
			})
			vi.mocked(setup.storageProvider.get).mockResolvedValue(wholePng)
			setup.mockResults.selectQueue = [
				[file],
				[buildWorkspaceMember({ workspaceId })],
				[file], // re-select FOR UPDATE inside tx
			]
			return { ...setup, file }
		}

		it('POST refuses a size mismatch with 422 and stores nothing', async () => {
			const { app, calls, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const body = buildCreateFileBody({ expected_size_bytes: 999 })

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(422)
			const json = await res.json()
			expect(json.error.code).toBe('SIZE_MISMATCH')
			expect(json.error.message).toContain('Nothing was stored')
			expect(calls.inserts).toHaveLength(0)
			expect(storageProvider.put).not.toHaveBeenCalled()
		})

		it('POST refuses a checksum mismatch with 422 and stores nothing', async () => {
			const { app, calls, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const body = buildCreateFileBody({ expected_sha256: 'b'.repeat(64) })

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(422)
			expect((await res.json()).error.code).toBe('CHECKSUM_MISMATCH')
			expect(calls.inserts).toHaveLength(0)
			expect(storageProvider.put).not.toHaveBeenCalled()
		})

		it('POST refuses base64 text sent as utf8 for a binary type with 400', async () => {
			const { app, calls, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const body = buildCreateFileBody({
				name: 'pic.png',
				mime_type: 'image/png',
				content: wholePng.toString('base64'),
			})

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(400)
			expect((await res.json()).error.code).toBe('ENCODING_MISMATCH')
			expect(calls.inserts).toHaveLength(0)
			expect(storageProvider.put).not.toHaveBeenCalled()
		})

		it('POST returns sha256 and an integrity warning for a cut-off PNG, and stores it', async () => {
			const { app, mockResults, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
			const body = buildCreateFileBody({
				name: 'pic.png',
				mime_type: 'image/png',
				content: cutPng.toString('base64'),
				encoding: 'base64',
				expected_size_bytes: cutPng.byteLength,
				expected_sha256: sha256Hex(cutPng),
			})
			mockResults.insertQueue = [[buildFile({ workspaceId, mimeType: 'image/png' })], [{ id: 'e' }]]

			const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

			expect(res.status).toBe(201)
			const json = await res.json()
			expect(json.sha256).toBe(sha256Hex(cutPng))
			expect(json.warnings).toHaveLength(1)
			expect(json.warnings[0]).toContain('IEND')
			expect(storageProvider.put).toHaveBeenCalledTimes(1)
		})

		it('PATCH blocks the 80 KB to 1,792 byte shrink with 409 and changes nothing', async () => {
			const { app, file, storageProvider } = guardSetup()

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, {
					content: cutPng.toString('base64'),
					encoding: 'base64',
				}),
			)

			expect(res.status).toBe(409)
			const json = await res.json()
			expect(json.error.code).toBe('FILE_SHRINK_BLOCKED')
			expect(json.error.message).toContain('allow_shrink=true')
			expect(storageProvider.put).not.toHaveBeenCalled()
			expect(fileSavedCaptures()).toHaveLength(0)
		})

		it('PATCH lets the same shrink through with allow_shrink and returns sha256', async () => {
			const { app, file, mockResults, storageProvider } = guardSetup()
			mockResults.updateQueue = [[{ ...file, sizeBytes: cutPng.byteLength }]]

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, {
					content: cutPng.toString('base64'),
					encoding: 'base64',
					allow_shrink: true,
				}),
			)

			expect(res.status).toBe(200)
			const json = await res.json()
			expect(json.sha256).toBe(sha256Hex(cutPng))
			expect(json.warnings).toHaveLength(1)
			expect(storageProvider.put).toHaveBeenCalledTimes(1)
		})

		it('PATCH lets the shrink through when FILE_WRITE_GUARD_DISABLED is 1', async () => {
			vi.stubEnv('FILE_WRITE_GUARD_DISABLED', '1')
			const { app, file, mockResults, storageProvider } = guardSetup()
			mockResults.updateQueue = [[{ ...file, sizeBytes: cutPng.byteLength }]]

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, {
					content: cutPng.toString('base64'),
					encoding: 'base64',
				}),
			)

			expect(res.status).toBe(200)
			expect(storageProvider.put).toHaveBeenCalledTimes(1)
		})

		it('PATCH refuses a size mismatch with 422 and writes nothing', async () => {
			const { app, file, storageProvider } = guardSetup()

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, {
					content: wholePng.toString('base64'),
					encoding: 'base64',
					expected_size_bytes: wholePng.byteLength - 1,
				}),
			)

			expect(res.status).toBe(422)
			expect((await res.json()).error.code).toBe('SIZE_MISMATCH')
			expect(storageProvider.put).not.toHaveBeenCalled()
		})

		it('PATCH with metadata only bypasses the guard', async () => {
			const { app, file, mockResults, storageProvider } = guardSetup()
			mockResults.updateQueue = [[{ ...file, name: 'renamed.png' }]]

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, {
					name: 'renamed.png',
					expected_size_bytes: 1,
				}),
			)

			expect(res.status).toBe(200)
			expect(storageProvider.put).not.toHaveBeenCalled()
		})
	})

	describe('file_saved event', () => {
		const oldBytes = Buffer.from('# Old\n')

		function patchSetup(actorType = 'human') {
			const setup = createImportTestApp(filesRoutes, '/api/files', 'test-actor-id', actorType)
			const file = buildFile({
				workspaceId,
				mimeType: 'text/markdown',
				contentHash: sha256Hex(oldBytes),
			})
			vi.mocked(setup.storageProvider.get).mockResolvedValue(oldBytes)
			setup.mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })], [file]]
			setup.mockResults.updateQueue = [[file]]
			return { ...setup, file }
		}

		it('is sent once after a save that changed the bytes', async () => {
			const { app, file } = patchSetup()

			await app.request(jsonRequest('PATCH', `/api/files/${file.id}`, { content: '# Mine\n' }))

			expect(fileSavedCaptures()).toHaveLength(1)
			const [, distinctId, props] = fileSavedCaptures()[0] as [string, string, unknown]
			expect(distinctId).toBe('test-actor-id')
			expect(props).toEqual({
				workspace_id: workspaceId,
				file_id: file.id,
				actor_type: 'human',
				file_type: 'text/markdown',
				size_bytes: file.sizeBytes,
				source: 'typed',
			})
		})

		it('takes actor_type and source from the server, not from the request body', async () => {
			const { app, file } = patchSetup('agent')

			await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, {
					content: '# Mine\n',
					actor_type: 'human',
					source: 'accepted_change',
				}),
			)

			expect(fileSavedCaptures()).toHaveLength(1)
			const [, , props] = fileSavedCaptures()[0] as [string, string, Record<string, unknown>]
			expect(props.actor_type).toBe('agent')
			expect(props.source).toBe('typed')
		})

		it('is not sent for a save with identical bytes', async () => {
			const { app, file } = patchSetup()

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, { content: oldBytes.toString('utf8') }),
			)

			expect(res.status).toBe(200)
			expect(fileSavedCaptures()).toHaveLength(0)
		})

		it('is not sent for a metadata-only update', async () => {
			const { app, file } = patchSetup()

			await app.request(jsonRequest('PATCH', `/api/files/${file.id}`, { name: 'renamed.md' }))

			expect(fileSavedCaptures()).toHaveLength(0)
		})

		it('is not sent for a refused save', async () => {
			const { app, file } = patchSetup()

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, {
					content: '# Mine\n',
					if_match: sha256Hex(Buffer.from('stale')),
				}),
			)

			expect(res.status).toBe(409)
			expect(fileSavedCaptures()).toHaveLength(0)
		})
	})
})

describe('file_write_integrity', () => {
	function integrityCaptures() {
		return vi
			.mocked(capturePosthogEvent)
			.mock.calls.filter(([event]) => event === 'file_write_integrity')
	}
	function lastProps() {
		return integrityCaptures().at(-1)?.[2] as Record<string, unknown>
	}

	beforeEach(() => {
		vi.stubEnv('FRONTEND_URL', 'http://localhost:5173')
		vi.mocked(capturePosthogEvent).mockClear()
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})

	it('emits one written event for a create, with the request and stored sizes', async () => {
		const { app, mockResults } = createImportTestApp(filesRoutes, '/api/files')
		const body = buildCreateFileBody({
			name: 'Budget.XLSX',
			mime_type: 'application/octet-stream',
			content: Buffer.from('twelve bytes').toString('base64'),
			encoding: 'base64',
		})
		const inserted = buildFile({
			workspaceId,
			name: body.name,
			mimeType: body.mime_type,
			sizeBytes: 12,
			contentHash: sha256Hex(Buffer.from('twelve bytes')),
		})
		mockResults.insertQueue = [[inserted], [{ id: 'evt-1' }]]

		const res = await app.request(
			jsonRequest('POST', '/api/files', body, { ...authedHeaders(), 'X-Client-Source': 'mcp' }),
		)

		expect(res.status).toBe(201)
		expect(integrityCaptures()).toHaveLength(1)
		expect(lastProps()).toMatchObject({
			outcome: 'written',
			op: 'create',
			path: 'mcp_inline',
			client_source: 'mcp',
			workspace_id: workspaceId,
			file_id: inserted.id,
			file_extension: 'xlsx',
			mime_type: 'application/octet-stream',
			is_binary: true,
			received_chars: body.content.length,
			received_chars_mod4: body.content.length % 4,
			declared_encoding: 'base64',
			decoded_bytes: 12,
			new_size_bytes: 12,
			previous_size_bytes: null,
			expected_sha_given: false,
			verified: false,
			error_class: null,
			http_status: 201,
		})
		expect(typeof lastProps().request_bytes).toBe('number')
	})

	it('emits one rejected event with invalid_base64 when the content is cut off', async () => {
		const { app } = createImportTestApp(filesRoutes, '/api/files')
		const full = Buffer.from('a binary payload that gets cut').toString('base64')
		const body = buildCreateFileBody({
			name: 'cut.png',
			mime_type: 'image/png',
			content: full.slice(0, full.length - 3),
			encoding: 'base64',
		})

		const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

		expect(res.status).toBe(400)
		expect(integrityCaptures()).toHaveLength(1)
		expect(lastProps()).toMatchObject({
			outcome: 'rejected',
			op: 'create',
			path: 'json',
			file_id: null,
			decoded_bytes: null,
			received_chars: body.content.length,
			received_chars_mod4: (full.length - 3) % 4,
			error_class: 'invalid_base64',
			error_code: 'VALIDATION_ERROR',
			http_status: 400,
		})
	})

	it('emits one failed event with storage_put_failed when the put fails', async () => {
		const { app, mockResults, storageProvider } = createImportTestApp(filesRoutes, '/api/files')
		const body = buildCreateFileBody()
		mockResults.insertQueue = [[buildFile({ workspaceId, name: body.name })]]
		vi.mocked(storageProvider.put).mockRejectedValueOnce(new Error('s3 down'))

		const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

		expect(res.status).toBe(500)
		expect(integrityCaptures()).toHaveLength(1)
		expect(lastProps()).toMatchObject({
			outcome: 'failed',
			file_id: null,
			error_class: 'storage_put_failed',
			http_status: 500,
		})
	})

	it('still emits one failed event when the create fails before anything is stored', async () => {
		const { app, mockResults } = createImportTestApp(filesRoutes, '/api/files')
		mockResults.insertQueue = []
		const body = buildCreateFileBody()
		vi.spyOn(console, 'error').mockImplementation(() => {})

		const res = await app.request(jsonRequest('POST', '/api/files', body, authedHeaders()))

		expect(res.status).toBeGreaterThanOrEqual(500)
		expect(integrityCaptures()).toHaveLength(1)
		expect(lastProps().outcome).toBe('failed')
		expect(typeof lastProps().error_class).toBe('string')
	})

	it('emits one written event for a content update, with previous and new sizes', async () => {
		const { app, mockResults } = createImportTestApp(filesRoutes, '/api/files')
		const file = buildFile({ workspaceId, mimeType: 'text/markdown', sizeBytes: 100 })
		const updated = { ...file, sizeBytes: 9, contentHash: sha256Hex(Buffer.from('# Updated')) }
		mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })], [file]]
		mockResults.updateQueue = [[updated]]

		const res = await app.request(
			jsonRequest('PATCH', `/api/files/${file.id}`, {
				content: '# Updated',
				expected_sha256: sha256Hex(Buffer.from('# Updated')),
			}),
		)

		expect(res.status).toBe(200)
		expect(integrityCaptures()).toHaveLength(1)
		expect(lastProps()).toMatchObject({
			outcome: 'written',
			op: 'update',
			file_id: file.id,
			workspace_id: workspaceId,
			previous_size_bytes: 100,
			new_size_bytes: 9,
			size_delta_pct: -91,
			expected_sha_given: true,
			verified: true,
			is_binary: false,
		})
	})

	it('emits one rejected not_found event when the file to update does not exist', async () => {
		const { app, mockResults } = createImportTestApp(filesRoutes, '/api/files')
		mockResults.selectQueue = [[]]

		const res = await app.request(
			jsonRequest(
				'PATCH',
				'/api/files/11111111-1111-4111-8111-111111111111',
				{ content: 'x' },
				authedHeaders(),
			),
		)

		expect(res.status).toBe(404)
		expect(integrityCaptures()).toHaveLength(1)
		expect(lastProps()).toMatchObject({
			outcome: 'rejected',
			op: 'update',
			error_class: 'not_found',
			http_status: 404,
		})
	})

	describe('guard fields', () => {
		const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
		const pngEnd = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])
		const wholePng = Buffer.concat([pngSignature, Buffer.alloc(81_920 - 20, 7), pngEnd])
		const cutPng = wholePng.subarray(0, 1792)

		function pngUpdateSetup(sizeAfter: number) {
			const setup = createImportTestApp(filesRoutes, '/api/files')
			const file = buildFile({ workspaceId, mimeType: 'image/png', sizeBytes: wholePng.byteLength })
			vi.mocked(setup.storageProvider.get).mockResolvedValue(wholePng)
			setup.mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })], [file]]
			setup.mockResults.updateQueue = [[{ ...file, sizeBytes: sizeAfter }]]
			return { ...setup, file }
		}

		it('sets shrink_overridden and integrity_ok false on a cut PNG written with allow_shrink', async () => {
			const { app, file } = pngUpdateSetup(cutPng.byteLength)

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, {
					content: cutPng.toString('base64'),
					encoding: 'base64',
					allow_shrink: true,
				}),
			)

			expect(res.status).toBe(200)
			expect(integrityCaptures()).toHaveLength(1)
			expect(lastProps()).toMatchObject({
				outcome: 'written',
				integrity_ok: false,
				shrink_overridden: true,
			})
		})

		it('leaves shrink_overridden false and sets integrity_ok true for a whole PNG', async () => {
			const { app, file } = pngUpdateSetup(wholePng.byteLength)

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, {
					content: wholePng.toString('base64'),
					encoding: 'base64',
					allow_shrink: true,
				}),
			)

			expect(res.status).toBe(200)
			expect(lastProps()).toMatchObject({ integrity_ok: true, shrink_overridden: false })
		})

		it('sets integrity_ok false on a create of a cut PNG, and null for an unchecked type', async () => {
			const { app, mockResults } = createImportTestApp(filesRoutes, '/api/files')
			const cutBody = buildCreateFileBody({
				name: 'pic.png',
				mime_type: 'image/png',
				content: cutPng.toString('base64'),
				encoding: 'base64',
			})
			mockResults.insertQueue = [[buildFile({ workspaceId, mimeType: 'image/png' })], [{ id: 'e' }]]
			await app.request(jsonRequest('POST', '/api/files', cutBody, authedHeaders()))
			expect(lastProps()).toMatchObject({ outcome: 'written', integrity_ok: false })

			vi.mocked(capturePosthogEvent).mockClear()
			mockResults.insertQueue = [[buildFile({ workspaceId })], [{ id: 'e2' }]]
			await app.request(jsonRequest('POST', '/api/files', buildCreateFileBody(), authedHeaders()))
			expect(lastProps()).toMatchObject({ outcome: 'written', integrity_ok: null })
		})

		it('leaves both guard fields at their defaults when the guard rejects the write', async () => {
			const { app, file } = pngUpdateSetup(cutPng.byteLength)

			const res = await app.request(
				jsonRequest('PATCH', `/api/files/${file.id}`, {
					content: cutPng.toString('base64'),
					encoding: 'base64',
				}),
			)

			expect(res.status).toBe(409)
			expect(lastProps()).toMatchObject({
				outcome: 'rejected',
				error_class: 'shrink_blocked',
				integrity_ok: null,
				shrink_overridden: false,
			})
		})
	})

	it('emits nothing for a metadata-only update', async () => {
		const { app, mockResults } = createImportTestApp(filesRoutes, '/api/files')
		const file = buildFile({ workspaceId, name: 'old.md' })
		mockResults.selectQueue = [[file], [buildWorkspaceMember({ workspaceId })], [file]]
		mockResults.updateQueue = [[{ ...file, name: 'new.md' }]]

		const res = await app.request(jsonRequest('PATCH', `/api/files/${file.id}`, { name: 'new.md' }))

		expect(res.status).toBe(200)
		expect(integrityCaptures()).toHaveLength(0)
	})
})
