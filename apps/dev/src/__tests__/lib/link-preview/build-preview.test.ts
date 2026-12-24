import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { StorageProvider } from '@maskin/storage'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildPreview } from '../../../lib/link-preview/build-preview'
import { sniffPreviewImage } from '../../../lib/link-preview/image-store'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')

let server: Server
let port = 0

beforeAll(async () => {
	server = createServer((req, res) => {
		const path = req.url ?? ''
		const html = (body: string) => {
			res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
			res.end(body)
		}
		if (path === '/full') {
			return html(
				'<head><title>Hello</title><meta property="og:description" content="A page">' +
					'<meta property="og:image" content="/cover.png"><link rel="icon" href="/icon.png"></head>',
			)
		}
		if (path === '/svg-image') {
			return html('<head><title>Svg</title><meta property="og:image" content="/cover.svg"></head>')
		}
		if (path === '/empty') return html('<head></head><body>nothing</body>')
		if (path === '/cover.png' || path === '/icon.png') {
			res.writeHead(200, { 'Content-Type': 'image/png' })
			return res.end(PNG)
		}
		if (path === '/cover.svg') {
			res.writeHead(200, { 'Content-Type': 'image/svg+xml' })
			return res.end(SVG)
		}
		if (path === '/not-html') {
			res.writeHead(200, { 'Content-Type': 'application/pdf' })
			return res.end('%PDF')
		}
		res.writeHead(404)
		res.end()
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	port = (server.address() as AddressInfo).port
})

afterAll(() => {
	server.closeAllConnections()
	server.close()
})

function memoryStorage() {
	const stored = new Map<string, Buffer>()
	const storage = {
		put: async (key: string, data: Buffer | Uint8Array) => {
			stored.set(key, Buffer.from(data as Uint8Array))
		},
	} as unknown as StorageProvider
	return { storage, stored }
}

const deps = () => ({
	resolve: async () => ['93.184.216.34'],
	dialAddress: '127.0.0.1',
	dialPort: port,
})

describe('buildPreview', () => {
	it('saves title, description and our own copy of the picture and the icon', async () => {
		const { storage, stored } = memoryStorage()
		const preview = await buildPreview(storage, 'http://example.test/full', deps())
		expect(preview).toMatchObject({
			url: 'http://example.test/full',
			status: 'ready',
			title: 'Hello',
			description: 'A page',
			site_name: 'example.test',
		})
		// Both point at our copy, never at the site.
		expect(preview.image_url).toMatch(/^\/api\/link-previews\/[0-9a-f-]{36}$/)
		expect(preview.icon_url).toMatch(/^\/api\/link-previews\/[0-9a-f-]{36}$/)
		expect(stored.size).toBe(2)
	})

	it('saves none for a page with no title and no description', async () => {
		const { storage } = memoryStorage()
		const preview = await buildPreview(storage, 'http://example.test/empty', deps())
		expect(preview).toMatchObject({ status: 'none', title: null, description: null })
	})

	it('saves none, never an error, for a missing, non-HTML or private address', async () => {
		const { storage } = memoryStorage()
		for (const address of [
			'http://example.test/missing',
			'http://example.test/not-html',
			'http://169.254.169.254/latest/meta-data/',
			'ftp://example.test/file',
			'http://example.test:8080/x',
		]) {
			const preview = await buildPreview(storage, address, deps())
			expect(preview, address).toMatchObject({ url: address, status: 'none', image_url: null })
		}
	})

	it('draws without a picture when the picture is an SVG', async () => {
		const { storage, stored } = memoryStorage()
		const preview = await buildPreview(storage, 'http://example.test/svg-image', deps())
		expect(preview.status).toBe('ready')
		expect(preview.image_url).toBeNull()
		// Only the icon was copied; the SVG never reached storage.
		expect([...stored.values()].every((b) => !b.equals(SVG))).toBe(true)
	})

	it('still saves a preview when storage fails', async () => {
		const storage = {
			put: async () => {
				throw new Error('storage down')
			},
		} as unknown as StorageProvider
		const preview = await buildPreview(storage, 'http://example.test/full', deps())
		expect(preview).toMatchObject({
			status: 'ready',
			title: 'Hello',
			image_url: null,
			icon_url: null,
		})
	})
})

describe('sniffPreviewImage', () => {
	it('knows pictures by their bytes and refuses SVG and anything else', () => {
		expect(sniffPreviewImage(PNG)).toBe('image/png')
		expect(sniffPreviewImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
		expect(sniffPreviewImage(Buffer.from('GIF89a....'))).toBe('image/gif')
		expect(sniffPreviewImage(Buffer.from('RIFF....WEBPVP8 '))).toBe('image/webp')
		expect(sniffPreviewImage(Buffer.from([0, 0, 1, 0, 1, 0, 16]))).toBe('image/x-icon')
		expect(sniffPreviewImage(SVG)).toBeNull()
		expect(sniffPreviewImage(Buffer.from('<html>'))).toBeNull()
	})
})
