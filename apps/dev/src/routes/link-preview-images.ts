import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import type { StorageProvider } from '@maskin/storage'
import { createApiError, validationFailureHook } from '../lib/errors'
import { linkPreviewImageKey, sniffPreviewImage } from '../lib/link-preview/image-store'
import { logger } from '../lib/logger'
import { errorSchema } from '../lib/openapi-schemas'

type Env = {
	Variables: {
		storageProvider: StorageProvider
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

// GET /:token - Serve our copy of a link preview's picture or site icon. Public (see the auth
// bypass in app-factory): an <img> tag cannot send an API key, and the point of the copy is that a
// reader never contacts the site. The random token is the whole address, so it cannot be guessed
// from a message or a chat. Only bytes that really are a picture are served, with the type read
// from the bytes, so nothing stored here can run as a page.
const getLinkPreviewImageRoute = createRoute({
	method: 'get',
	path: '/{token}',
	tags: ['Conversations'],
	summary: "Get a link preview's saved picture or icon",
	request: { params: z.object({ token: z.string().uuid() }) },
	responses: {
		200: { description: 'Image bytes (PNG, JPEG, GIF, WebP or ICO)' },
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'No such image' },
	},
})

app.openapi(getLinkPreviewImageRoute, (async (c) => {
	const storage = c.get('storageProvider')
	const { token } = c.req.valid('param')

	let bytes: Buffer
	try {
		bytes = await storage.get(linkPreviewImageKey(token))
	} catch (err) {
		logger.warn('Link preview image not read from storage', { error: String(err) })
		return c.json(createApiError('NOT_FOUND', 'No such image'), 404)
	}
	const contentType = sniffPreviewImage(bytes)
	if (!contentType) return c.json(createApiError('NOT_FOUND', 'No such image'), 404)

	return c.body(new Uint8Array(bytes), 200, {
		'Content-Type': contentType,
		'Cache-Control': 'public, max-age=31536000, immutable',
		'X-Content-Type-Options': 'nosniff',
		'Content-Security-Policy': "default-src 'none'; sandbox",
	})
}) as RouteHandler<typeof getLinkPreviewImageRoute, Env>)

export default app
