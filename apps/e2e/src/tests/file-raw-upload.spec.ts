import { createHash, randomBytes } from 'node:crypto'
import { expect, test } from '../fixtures/auth.fixture'

// An agent uploads a file from its sandbox as a raw request body, reads it back through the raw
// route, and cannot silently replace it with a much smaller file. API only, no browser.

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

/** A zip-shaped file: local header, filler, end-of-central-directory record. */
function zipHeaded(totalBytes: number): Buffer {
	const head = Buffer.from([0x50, 0x4b, 0x03, 0x04])
	const eocd = Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)])
	return Buffer.concat([head, randomBytes(totalBytes - head.length - eocd.length), eocd])
}

test.describe('Raw file upload and replace', () => {
	test('upload, read back byte for byte, refuse a sharp shrink, accept it when asked', async ({
		request,
		account,
	}) => {
		const auth = {
			Authorization: `Bearer ${account.apiKey}`,
			'X-Workspace-Id': account.workspaceId,
		}
		const original = zipHeaded(65 * 1024)

		const created = await request.post(
			`/api/files/upload?name=bundle.zip&expected_sha256=${sha256(original)}&expected_size_bytes=${original.length}`,
			{ headers: auth, data: original },
		)
		expect(created.status()).toBe(201)
		const file = await created.json()
		expect(file.sha256).toBe(sha256(original))
		expect(file.sizeBytes).toBe(original.length)

		const read = await request.get(`/api/files/${file.id}/raw`, { headers: auth })
		expect(read.status()).toBe(200)
		expect(sha256(await read.body())).toBe(sha256(original))

		// A 2 KB replacement is a 97% shrink: refused, and the old bytes are still served.
		const tiny = zipHeaded(2 * 1024)
		const refused = await request.put(`/api/files/${file.id}/upload`, { headers: auth, data: tiny })
		expect(refused.status()).toBe(409)
		expect((await refused.json()).error.code).toBe('FILE_SHRINK_BLOCKED')
		const unchanged = await request.get(`/api/files/${file.id}/raw`, { headers: auth })
		expect(sha256(await unchanged.body())).toBe(sha256(original))

		const allowed = await request.put(`/api/files/${file.id}/upload?allow_shrink=true`, {
			headers: auth,
			data: tiny,
		})
		expect(allowed.status()).toBe(200)
		expect((await allowed.json()).sha256).toBe(sha256(tiny))
		const replaced = await request.get(`/api/files/${file.id}/raw`, { headers: auth })
		expect(sha256(await replaced.body())).toBe(sha256(tiny))
	})
})
