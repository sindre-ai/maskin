import { OpenAPIHono } from '@hono/zod-openapi'
import type { StorageProvider } from '@maskin/storage'
import { describe, expect, it } from 'vitest'
import { linkPreviewImageKey } from '../../lib/link-preview/image-store'
import linkPreviewImageRoutes from '../../routes/link-preview-images'

const TOKEN = '3f2b6c2e-6c0e-4a52-9d4b-1d7a8c1f9e11'
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')

function appWith(files: Record<string, Buffer>) {
	const storage = {
		get: async (key: string) => {
			const file = files[key]
			if (!file) throw new Error('NoSuchKey')
			return file
		},
	} as unknown as StorageProvider
	const app = new OpenAPIHono<{ Variables: { storageProvider: StorageProvider } }>()
	app.use('*', async (c, next) => {
		c.set('storageProvider', storage)
		await next()
	})
	app.route('/api/link-previews', linkPreviewImageRoutes as never)
	return app
}

describe('GET /api/link-previews/:token', () => {
	it('serves a saved picture with the type read from its bytes, safe to cache and not to run', async () => {
		const res = await appWith({ [linkPreviewImageKey(TOKEN)]: PNG }).request(
			`/api/link-previews/${TOKEN}`,
		)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toBe('image/png')
		expect(res.headers.get('x-content-type-options')).toBe('nosniff')
		expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
		expect(res.headers.get('cache-control')).toContain('immutable')
		expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true)
	})

	it('answers 404 for an unknown token and for bytes that are not a picture', async () => {
		const app = appWith({ [linkPreviewImageKey(TOKEN)]: SVG })
		expect((await app.request(`/api/link-previews/${TOKEN}`)).status).toBe(404)
		expect(
			(await app.request('/api/link-previews/00000000-0000-4000-8000-000000000000')).status,
		).toBe(404)
		expect((await app.request('/api/link-previews/not-a-token')).status).toBe(400)
	})
})
