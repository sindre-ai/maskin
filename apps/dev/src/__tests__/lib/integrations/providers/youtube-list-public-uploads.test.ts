import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const getIntegrationCredential = vi.fn()
const getCredential = vi.fn()
const listYoutubeConnections = vi.fn()
const getValidToken = vi.fn()
const chargeYoutubeQuota = vi.fn()

vi.mock('../../../../lib/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('../../../../lib/analytics/youtube-events', () => ({
	trackYoutubeToolCalled: vi.fn(),
}))
vi.mock('../../../../lib/integrations/lookup', () => ({
	getIntegrationCredential: (...args: unknown[]) => getIntegrationCredential(...args),
	getCredential: (...args: unknown[]) => getCredential(...args),
}))
vi.mock('../../../../lib/integrations/providers/youtube/connections', () => ({
	YOUTUBE_PROVIDER: 'youtube',
	listYoutubeConnections: (...args: unknown[]) => listYoutubeConnections(...args),
}))
vi.mock('../../../../lib/integrations/oauth/token-manager', () => ({
	TokenManager: class {
		getValidToken = getValidToken
		markRevoked = vi.fn()
	},
}))
vi.mock('../../../../lib/integrations/providers/youtube/quota', () => ({
	chargeYoutubeQuota: (...args: unknown[]) => chargeYoutubeQuota(...args),
}))

import { clearYoutubeCache } from '../../../../lib/integrations/providers/youtube/cache'
import { createYoutubeMcpServer } from '../../../../lib/integrations/providers/youtube/mcp-server'

const CHANNEL = { items: [{ id: 'UC1', contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }] }

const item = (videoId: string, videoPublishedAt?: string) => ({
	snippet: { title: `Title ${videoId}`, description: `About ${videoId}` },
	contentDetails: { videoId, ...(videoPublishedAt ? { videoPublishedAt } : {}) },
})

function jsonResponse(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), { status })
}

async function connect() {
	const server = createYoutubeMcpServer({
		db: {} as never,
		workspaceId: 'ws-1',
		actorId: 'agent-1',
	})
	const client = new Client({ name: 'c', version: '0.0.0' })
	const [a, b] = InMemoryTransport.createLinkedPair()
	await Promise.all([server.connect(a), client.connect(b)])
	return client
}

const call = (client: Client, args: Record<string, unknown> = {}) =>
	client.callTool({
		name: 'youtube__list_public_uploads',
		arguments: { channel: 'UCLKPca3kwwd-B59HNr-_lvA', ...args },
	})

const text = (result: Awaited<ReturnType<Client['callTool']>>) =>
	JSON.parse((result.content as Array<{ text: string }>)[0].text)

describe('youtube__list_public_uploads through the real client', () => {
	let fetchSpy: ReturnType<typeof vi.spyOn>
	let channelsResponse: () => Response
	let playlistResponse: (url: string) => Response

	beforeEach(() => {
		clearYoutubeCache()
		getIntegrationCredential.mockReset().mockResolvedValue({ id: 'int-1' })
		getCredential.mockReset()
		listYoutubeConnections
			.mockReset()
			.mockResolvedValue([{ integration_id: 'int-1', account: 'a@example.com' }])
		getValidToken.mockReset().mockResolvedValue('ya29.token')
		chargeYoutubeQuota.mockReset().mockResolvedValue(undefined)
		channelsResponse = () => jsonResponse(CHANNEL)
		playlistResponse = () => jsonResponse({ items: [item('v1', '2026-11-26T10:00:00Z')] })
		fetchSpy = vi
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async (url) =>
				String(url).includes('/channels?') ? channelsResponse() : playlistResponse(String(url)),
			)
	})
	afterEach(() => vi.restoreAllMocks())

	it('looks the channel up by id, then reads its uploads playlist 50 at a time, never search', async () => {
		const client = await connect()

		const result = await call(client)

		const urls = fetchSpy.mock.calls.map(([u]) => String(u))
		expect(urls).toHaveLength(2)
		expect(urls[0]).toBe(
			'https://www.googleapis.com/youtube/v3/channels?part=contentDetails&id=UCLKPca3kwwd-B59HNr-_lvA',
		)
		expect(urls[1]).toBe(
			'https://www.googleapis.com/youtube/v3/playlistItems?part=snippet%2CcontentDetails&playlistId=UU1&maxResults=50',
		)
		expect(urls.some((u) => u.includes('/search'))).toBe(false)
		expect(text(result)).toEqual({
			videos: [
				{
					videoId: 'v1',
					title: 'Title v1',
					description: 'About v1',
					publishedAt: '2026-11-26T10:00:00Z',
				},
			],
		})
	})

	it('resolves a handle with forHandle', async () => {
		const client = await connect()

		await call(client, { channel: 'https://www.youtube.com/@aiDotEngineer' })

		expect(String(fetchSpy.mock.calls[0]?.[0])).toContain('forHandle=%40aiDotEngineer')
	})

	it('charges 1 unit for the channel lookup and 1 for the page, both to the data bucket', async () => {
		const client = await connect()

		await call(client)

		expect(chargeYoutubeQuota.mock.calls.map((c) => [c[2], c[3]])).toEqual([
			[1, 'data'],
			[1, 'data'],
		])
	})

	it('pages: returns nextPageToken and sends it back as pageToken, reading the channel once', async () => {
		playlistResponse = (url) =>
			url.includes('pageToken=tok2')
				? jsonResponse({ items: [item('v3', '2026-11-20T10:00:00Z')] })
				: jsonResponse({
						nextPageToken: 'tok2',
						items: [item('v1', '2026-11-26T10:00:00Z'), item('v2', '2026-11-25T10:00:00Z')],
					})
		const client = await connect()

		const first = text(await call(client))
		chargeYoutubeQuota.mockClear()
		const second = text(await call(client, { page_token: first.nextPageToken }))

		expect(first.videos.map((v: { videoId: string }) => v.videoId)).toEqual(['v1', 'v2'])
		expect(first.nextPageToken).toBe('tok2')
		expect(second.videos.map((v: { videoId: string }) => v.videoId)).toEqual(['v3'])
		expect(second.nextPageToken).toBeUndefined()
		// The channel lookup is cached, so the second page costs one unit.
		expect(chargeYoutubeQuota.mock.calls.map((c) => c[2])).toEqual([1])
	})

	it('published_after keeps newer uploads and stops paging once a page reaches older ones', async () => {
		playlistResponse = () =>
			jsonResponse({
				nextPageToken: 'tok2',
				items: [
					item('v1', '2026-11-26T10:00:00Z'),
					item('v2', '2026-06-03T00:00:00Z'),
					item('v3', '2026-06-02T23:59:59Z'),
				],
			})
		const client = await connect()

		const result = text(await call(client, { published_after: '2026-06-03' }))

		expect(result.videos.map((v: { videoId: string }) => v.videoId)).toEqual(['v1', 'v2'])
		expect(result.nextPageToken).toBeUndefined()
	})

	it('published_after keeps the page token while every upload on the page is new enough', async () => {
		playlistResponse = () =>
			jsonResponse({ nextPageToken: 'tok2', items: [item('v1', '2026-11-26T10:00:00Z')] })
		const client = await connect()

		const result = text(await call(client, { published_after: '2026-06-03' }))

		expect(result.nextPageToken).toBe('tok2')
	})

	it('leaves out private or deleted videos, which carry no publish time', async () => {
		playlistResponse = () =>
			jsonResponse({ items: [item('gone'), item('v1', '2026-11-26T10:00:00Z')] })
		const client = await connect()

		const result = text(await call(client))

		expect(result.videos.map((v: { videoId: string }) => v.videoId)).toEqual(['v1'])
	})

	it('refuses a date it cannot read before any YouTube call', async () => {
		const client = await connect()

		const result = await call(client, { published_after: 'last spring' })

		expect(result.isError).toBe(true)
		expect(text(result).error.code).toBe('INVALID_INPUT')
		expect(fetchSpy).not.toHaveBeenCalled()
		expect(chargeYoutubeQuota).not.toHaveBeenCalled()
	})

	it('answers NOT_FOUND when the channel does not exist', async () => {
		channelsResponse = () => jsonResponse({ pageInfo: { totalResults: 0 } })
		const client = await connect()

		const result = await call(client)

		expect(result.isError).toBe(true)
		expect(text(result).error.code).toBe('NOT_FOUND')
		expect(fetchSpy).toHaveBeenCalledTimes(1)
	})

	it('answers NOT_FOUND when Google says the uploads playlist is not there', async () => {
		playlistResponse = () =>
			jsonResponse({ error: { errors: [{ reason: 'playlistNotFound' }] } }, 404)
		const client = await connect()

		const result = await call(client)

		expect(result.isError).toBe(true)
		expect(text(result).error.code).toBe('NOT_FOUND')
	})

	it('costs zero units when the same call repeats inside the cache window', async () => {
		const client = await connect()
		await call(client)
		chargeYoutubeQuota.mockClear()
		fetchSpy.mockClear()

		await call(client)

		expect(chargeYoutubeQuota).not.toHaveBeenCalled()
		expect(fetchSpy).not.toHaveBeenCalled()
	})
})
