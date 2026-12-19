import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
	FACEBOOK_GRAPH_VERSION,
	FacebookPublishError,
	publishFacebookPagePost,
	resolveFacebookPageId,
} from '../../lib/facebook-page-publish'

const TOKEN = 'EAAG-fake-page-token-do-not-use-0123456789'

interface Seen {
	method: string
	path: string
	contentType: string | undefined
	authorization: string | undefined
	form: URLSearchParams
}

/** A dummy Graph API: one route, one canned answer, and the request it received. */
async function dummyGraph(answer: { status: number; body: string }): Promise<{
	base: string
	seen: Seen[]
	close: () => Promise<void>
}> {
	const seen: Seen[] = []
	const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
		let raw = ''
		req.on('data', (chunk) => {
			raw += String(chunk)
		})
		req.on('end', () => {
			seen.push({
				method: req.method ?? '',
				path: req.url ?? '',
				contentType: req.headers['content-type'],
				authorization: req.headers.authorization,
				form: new URLSearchParams(raw),
			})
			res.writeHead(answer.status, { 'Content-Type': 'application/json' })
			res.end(answer.body)
		})
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	const { port } = server.address() as AddressInfo
	return {
		base: `http://127.0.0.1:${port}`,
		seen,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	}
}

let open: Array<() => Promise<void>> = []
afterEach(async () => {
	await Promise.all(open.map((close) => close()))
	open = []
})

describe('publishFacebookPagePost', () => {
	it('posts the text to me/feed with the token in the body and returns the post link', async () => {
		const graph = await dummyGraph({ status: 200, body: JSON.stringify({ id: '123_456' }) })
		open.push(graph.close)

		const result = await publishFacebookPagePost({
			accessToken: TOKEN,
			text: 'Hej fra Maskin.',
			graphBase: graph.base,
		})

		expect(result).toEqual({
			postId: '123_456',
			postUrl: 'https://www.facebook.com/123_456',
		})
		expect(graph.seen).toHaveLength(1)
		expect(graph.seen[0]?.method).toBe('POST')
		expect(graph.seen[0]?.path).toBe(`/${FACEBOOK_GRAPH_VERSION}/me/feed`)
		expect(graph.seen[0]?.contentType).toContain('application/x-www-form-urlencoded')
		expect(graph.seen[0]?.form.get('message')).toBe('Hej fra Maskin.')
		expect(graph.seen[0]?.form.get('access_token')).toBe(TOKEN)
		// The token never appears in the URL, so a proxy log cannot capture it.
		expect(graph.seen[0]?.path).not.toContain(TOKEN)
	})

	it('posts to the page id when one is set, for a system user token', async () => {
		const graph = await dummyGraph({ status: 200, body: JSON.stringify({ id: '123_456' }) })
		open.push(graph.close)

		await publishFacebookPagePost({
			accessToken: TOKEN,
			text: 'Hej fra Maskin.',
			pageId: '101544239',
			graphBase: graph.base,
		})

		expect(graph.seen[0]?.path).toBe(`/${FACEBOOK_GRAPH_VERSION}/101544239/feed`)
	})

	it('refuses a page id that is not numeric, before calling Graph', async () => {
		await expect(
			publishFacebookPagePost({ accessToken: TOKEN, text: 'Hej', pageId: 'page/../me' }),
		).rejects.toThrow('must be numeric')
	})

	it('surfaces Meta’s own error and never repeats the token', async () => {
		const graph = await dummyGraph({
			status: 400,
			body: JSON.stringify({
				error: { message: `Invalid OAuth access token ${TOKEN}.`, type: 'OAuthException' },
			}),
		})
		open.push(graph.close)

		const failure = await publishFacebookPagePost({
			accessToken: TOKEN,
			text: 'Hej',
			graphBase: graph.base,
		}).catch((err: unknown) => err)

		expect(failure).toBeInstanceOf(FacebookPublishError)
		expect((failure as FacebookPublishError).status).toBe(400)
		const message = (failure as Error).message
		expect(message).toContain('Invalid OAuth access token')
		expect(message).toContain('[redacted]')
		expect(message).not.toContain(TOKEN)
	})

	it('fails with a clear message when Graph answers without a post id', async () => {
		const graph = await dummyGraph({ status: 200, body: JSON.stringify({ ok: true }) })
		open.push(graph.close)

		await expect(
			publishFacebookPagePost({ accessToken: TOKEN, text: 'Hej', graphBase: graph.base }),
		).rejects.toThrow('without a post id')
	})

	it('fails with a clear message when Graph is not reachable', async () => {
		await expect(
			publishFacebookPagePost({
				accessToken: TOKEN,
				text: 'Hej',
				graphBase: 'http://127.0.0.1:1',
				timeoutMs: 1000,
			}),
		).rejects.toThrow('could not be reached')
	})

	it('refuses an empty token or empty text before calling Graph', async () => {
		await expect(publishFacebookPagePost({ accessToken: '  ', text: 'Hej' })).rejects.toThrow(
			'No Page access token',
		)
		await expect(publishFacebookPagePost({ accessToken: TOKEN, text: '   ' })).rejects.toThrow(
			'no text',
		)
	})
})

describe('resolveFacebookPageId', () => {
	it('returns the id when the token reaches exactly one Page, and keeps the token out of the URL', async () => {
		const graph = await dummyGraph({
			status: 200,
			body: JSON.stringify({ data: [{ id: '101544239' }] }),
		})
		open.push(graph.close)

		const pageId = await resolveFacebookPageId({ accessToken: TOKEN, graphBase: graph.base })

		expect(pageId).toBe('101544239')
		expect(graph.seen[0]?.method).toBe('GET')
		expect(graph.seen[0]?.path).toContain('/me/accounts')
		expect(graph.seen[0]?.path).not.toContain(TOKEN)
		expect(graph.seen[0]?.authorization).toBe(`Bearer ${TOKEN}`)
	})

	it('returns null when the token has no accounts edge, as a Page token does', async () => {
		const graph = await dummyGraph({
			status: 400,
			body: JSON.stringify({ error: { message: 'Unsupported get request.' } }),
		})
		open.push(graph.close)

		await expect(
			resolveFacebookPageId({ accessToken: TOKEN, graphBase: graph.base }),
		).resolves.toBeNull()
	})

	it('refuses to guess when the token reaches more than one Page', async () => {
		const graph = await dummyGraph({
			status: 200,
			body: JSON.stringify({ data: [{ id: '101544239' }, { id: '202655340' }] }),
		})
		open.push(graph.close)

		await expect(
			resolveFacebookPageId({ accessToken: TOKEN, graphBase: graph.base }),
		).rejects.toThrow('more than one Facebook Page')
	})
})
