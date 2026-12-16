import { describe, expect, it } from 'vitest'
import { callLinkedInWithRetry } from '../../../../../lib/integrations/providers/linkedin-unipile/operations'
import { createLinkedInHttpClient } from '../../../../../lib/integrations/providers/linkedin-unipile/unipile-client'

/**
 * Unipile refuses a JSON body past about 1 MB with 413 "Use multipart body to send larger
 * files". A 5-image carousel of about 1.4 MB is about 1.9 MB as base64 JSON, so the client
 * retries that one answer as multipart. These tests pin both requests.
 */

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function image(n: number, bytes: number) {
	const buf = Buffer.alloc(bytes, n)
	Buffer.from(PNG_HEAD).copy(buf)
	return {
		content: buf.toString('base64'),
		content_type: 'image/png' as const,
		filename: `s${n}.png`,
	}
}

type Call = { url: string; init: RequestInit }

function clientWith(responses: Array<{ status: number; body: unknown }>) {
	const calls: Call[] = []
	const fetchImpl = (async (url: string, init: RequestInit) => {
		calls.push({ url, init })
		const next = responses[Math.min(calls.length - 1, responses.length - 1)]
		return new Response(JSON.stringify(next.body), { status: next.status })
	}) as unknown as typeof fetch
	const client = createLinkedInHttpClient({
		baseUrl: 'https://api.unipile.test',
		apiKey: 'k',
		fetchImpl,
	})
	return { client, calls }
}

const TOO_LARGE = {
	status: 413,
	body: { detail: 'Use multipart body to send larger files.' },
}
const CREATED = { status: 200, body: { object: 'PostCreated', post_id: 'p1' } }

describe('publishPost with files', () => {
	it('retries a 413 as multipart with one file part per image and posts once', async () => {
		const { client, calls } = clientWith([TOO_LARGE, CREATED])
		const attachments = [1, 2, 3, 4, 5].map((n) => image(n, 280 * 1024))
		const result = await client.publishPost({
			account_id: 'acc_1',
			text: 'five slides',
			post_as: 'urn:li:organization:130474200',
			mentions: [{ name: 'Ada', profile_id: 'ada-1' }],
			attachments,
		})
		expect(result.status).toBe(200)
		expect(calls).toHaveLength(2)
		expect(typeof calls[0].init.body).toBe('string')
		expect((calls[0].init.headers as Record<string, string>)['Content-Type']).toBe(
			'application/json',
		)

		const retry = calls[1]
		expect(retry.url).toBe('https://api.unipile.test/v2/acc_1/posts')
		expect(retry.init.body).toBeInstanceOf(FormData)
		// fetch must set the multipart boundary itself.
		expect(retry.init.headers as Record<string, string>).not.toHaveProperty('Content-Type')
		expect((retry.init.headers as Record<string, string>)['X-API-KEY']).toBe('k')
		const form = retry.init.body as FormData
		expect(form.get('text')).toBe('five slides')
		expect(form.get('post_as')).toBe('130474200')
		expect(form.get('mentions[0][name]')).toBe('Ada')
		expect(form.get('mentions[0][profile_id]')).toBe('ada-1')
		expect(form.has('attachments')).toBe(false)
		for (let i = 0; i < 5; i++) {
			const part = form.get(`attachments[${i}]`) as File
			expect(part.name).toBe(`s${i + 1}.png`)
			expect(part.type).toBe('image/png')
			expect(part.size).toBe(280 * 1024)
		}
		expect(form.has('attachments[5]')).toBe(false)
	})

	it('sends one JSON request when Unipile accepts it', async () => {
		const { client, calls } = clientWith([CREATED])
		await client.publishPost({
			account_id: 'acc_1',
			text: 'one image',
			attachments: [image(1, 1024)],
		})
		expect(calls).toHaveLength(1)
		expect(typeof calls[0].init.body).toBe('string')
	})

	it('does not retry a 413 on a text-only post or on files it cannot rebuild', async () => {
		const textOnly = clientWith([TOO_LARGE])
		expect((await textOnly.client.publishPost({ account_id: 'a', text: 't' })).status).toBe(413)
		expect(textOnly.calls).toHaveLength(1)

		const raw = clientWith([TOO_LARGE])
		await raw.client.publishPost({ account_id: 'a', text: 't', attachments: [{ id: 'x' }] })
		expect(raw.calls).toHaveLength(1)
	})

	it('does not retry a non-413 refusal as multipart', async () => {
		const { client, calls } = clientWith([{ status: 400, body: { detail: 'bad' } }])
		await client.publishPost({ account_id: 'a', text: 't', attachments: [image(1, 10)] })
		expect(calls).toHaveLength(1)
	})
})

describe('a post that is still too large', () => {
	it('says what to change and that nothing was posted', async () => {
		const { client, calls } = clientWith([TOO_LARGE, TOO_LARGE])
		await expect(
			callLinkedInWithRetry(
				() => client.publishPost({ account_id: 'a', text: 't', attachments: [image(1, 10)] }),
				{ mutating: true },
			),
		).rejects.toMatchObject({
			code: 'INVALID_INPUT',
			message: expect.stringContaining('Nothing was posted. Try fewer or smaller images.'),
		})
		expect(calls).toHaveLength(2)
	})
})
