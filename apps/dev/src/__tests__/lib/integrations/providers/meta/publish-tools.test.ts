import type { Database } from '@maskin/db'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../../../lib/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('../../../../../lib/events/record-event', () => ({ recordEvent: vi.fn() }))
const buildApprovalPreview = vi.hoisted(() => vi.fn())
vi.mock('../../../../../lib/object-preview', () => ({ buildApprovalPreview }))
const findCurrentApproval = vi.hoisted(() => vi.fn())
const hasDelivered = vi.hoisted(() => vi.fn(async () => false))
vi.mock('../../../../../lib/object-delivery', () => ({ findCurrentApproval, hasDelivered }))
const decideSend = vi.hoisted(() => vi.fn())
const recordAutoSent = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../../../../lib/send-gate', () => ({ decideSend, recordAutoSent }))
const recordSendOutcome = vi.hoisted(() =>
	vi.fn(async () => ({ delivered: true, task_closed: true })),
)
vi.mock('../../../../../lib/send-closure', () => ({ recordSendOutcome }))

import { flatLevels } from '../../../../../lib/integrations/agent-access'
import type { MetaCredentials } from '../../../../../lib/integrations/providers/meta/credentials'
import {
	type MetaMcpContext,
	createMetaMcpServer,
} from '../../../../../lib/integrations/providers/meta/mcp-server'
import { gateMcpServer } from '../../../../../lib/integrations/tool-gate'
import { classifyLevel } from '../../../../../lib/integrations/tool-kinds'

const SYSTEM = 'SYSTEM-TOKEN-SECRET-VALUE-0001'
const ADMIN = 'ADMIN-TOKEN-SECRET-VALUE-0002'
const PAGE_TOKEN = 'PAGE-TOKEN'
const OBJECT = '11111111-1111-4111-8111-111111111111'
const credentials: MetaCredentials = {
	appId: '111',
	appSecret: 'app-secret-value',
	verifyToken: 'v',
	system: { token: SYSTEM, expiresAt: null, checkedAt: Date.now() },
	admin: { token: ADMIN, expiresAt: null, checkedAt: Date.now() },
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

/** Rows the two selects of a post read: the object, then its files. */
function fakeDb(object: unknown, fileRows: unknown[]) {
	const queue = [[object], fileRows]
	return {
		select: () => ({
			from: () => ({
				where: () => {
					const rows = queue.shift() ?? []
					return Object.assign(Promise.resolve(rows), { limit: async () => rows })
				},
			}),
		}),
	} as unknown as Database
}

const OBJ = {
	id: OBJECT,
	type: 'task',
	status: 'todo',
	workspaceId: 'ws-1',
	content: 'x',
	metadata: {},
}
const fileRow = (id: string, mimeType: string, sizeBytes = 1000, updatedAt = new Date(0)) => ({
	id,
	name: `${id}.bin`,
	mimeType,
	sizeBytes,
	storageKey: `k/${id}`,
	updatedAt,
})
const previewOf = (kind: string, ids: string[], missing: string[] = []) => ({
	kind,
	body: 'A caption',
	missing,
	content_hash: 'hash-1',
	media: ids.map((file_id) => ({ file_id, name: file_id, mime_type: 'x' })),
})

const storage = {
	presignDownload: vi.fn(async (key: string) => `https://files.example.com/${key}?sig=1`),
}

type Route = (url: URL, init: RequestInit | undefined) => Response | undefined

/** A stand-in for Graph. Routes are tried in order; an unmatched call fails the test loudly. */
function fakeGraph(routes: Route[]) {
	return vi.fn(async (url: URL | string | Request, init?: RequestInit) => {
		const u = new URL(String(url))
		for (const route of routes) {
			const res = route(u, init)
			if (res) return res
		}
		throw new Error(`unexpected Graph call: ${init?.method ?? 'GET'} ${u.pathname}${u.search}`)
	})
}
const when =
	(method: string, suffix: string, answer: () => Response): Route =>
	(u, init) =>
		(init?.method ?? 'GET') === method && u.pathname.endsWith(suffix) ? answer() : undefined
const whenFields =
	(fields: string, answer: () => Response): Route =>
	(u) =>
		u.searchParams.get('fields') === fields ? answer() : undefined

async function connect(opts: {
	db: Database
	graph: ReturnType<typeof fakeGraph>
	level?: 'draft' | 'read_write' | 'read'
	storageImpl?: MetaMcpContext['storage']
}) {
	const trackToolCalled = vi.fn(async () => undefined)
	const ctx: MetaMcpContext = {
		db: opts.db,
		workspaceId: 'ws-1',
		actorId: 'agent-1',
		sessionId: 'sess-1',
		integrationId: 'int-1',
		loadCredentials: async () => credentials,
		fetchImpl: opts.graph as unknown as typeof fetch,
		storage: opts.storageImpl ?? storage,
		sleep: async () => undefined,
		pollMs: 1,
		maxWaitMs: 3,
		trackToolCalled,
	}
	const server = createMetaMcpServer(ctx, (s) =>
		gateMcpServer(s, {
			db: ctx.db,
			workspaceId: 'ws-1',
			actorId: 'agent-1',
			integrationId: 'int-1',
			provider: 'meta',
			providerLabel: 'Meta',
			levels: flatLevels(opts.level ?? 'draft'),
		}),
	)
	const client = new Client({ name: 'c', version: '0.0.0' })
	const [a, b] = InMemoryTransport.createLinkedPair()
	await Promise.all([server.connect(a), client.connect(b)])
	return { client, trackToolCalled }
}

const payload = (r: Awaited<ReturnType<Client['callTool']>>) =>
	JSON.parse((r.content as Array<{ text: string }>)[0].text)
const paths = (graph: ReturnType<typeof fakeGraph>) =>
	graph.mock.calls.map(
		([u, init]) =>
			`${(init as RequestInit | undefined)?.method ?? 'GET'} ${new URL(String(u)).pathname.replace(/^\/v[\d.]+/, '')}`,
	)
const bodyOf = (graph: ReturnType<typeof fakeGraph>, suffix: string) => {
	const call = graph.mock.calls.find(([u]) => new URL(String(u)).pathname.endsWith(suffix))
	return JSON.parse(String((call?.[1] as RequestInit).body))
}

const IG_ROUTES = (extra: Route[] = []): Route[] => [
	whenFields('instagram_business_account', () =>
		json({ instagram_business_account: { id: 'IG1' } }),
	),
	whenFields('quota_usage,config', () =>
		json({ data: [{ quota_usage: 3, config: { quota_total: 100 } }] }),
	),
	...extra,
]

const IG_ARGS = { object_id: OBJECT, page_id: '1234567', format: 'photo' }

describe('Meta publish tools', () => {
	beforeEach(() => {
		buildApprovalPreview.mockReset()
		findCurrentApproval.mockReset()
		hasDelivered.mockResolvedValue(false)
		decideSend.mockReset()
		decideSend.mockResolvedValue('needs_approval')
		recordAutoSent.mockClear()
		recordSendOutcome.mockClear()
		storage.presignDownload.mockClear()
	})

	it('places both publish tools at Draft', () => {
		expect(classifyLevel('meta', 'instagram_publish', undefined)).toBe('draft')
		expect(classifyLevel('meta', 'page_publish', undefined)).toBe('draft')
	})

	it('publishes an approved photo: container, wait until finished, publish, then records the send', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('instagram_post', ['f1']))
		findCurrentApproval.mockResolvedValue({ id: 5, actorId: 'person-1', createdAt: new Date() })
		const graph = fakeGraph(
			IG_ROUTES([
				when('POST', '/IG1/media', () => json({ id: 'C1' })),
				whenFields('status_code,status', () => json({ status_code: 'FINISHED' })),
				when('POST', '/IG1/media_publish', () => json({ id: 'M1' })),
			]),
		)
		const { client, trackToolCalled } = await connect({
			db: fakeDb(OBJ, [fileRow('f1', 'image/jpeg')]),
			graph,
		})
		const res = await client.callTool({ name: 'instagram_publish', arguments: IG_ARGS })
		expect(res.isError).toBeFalsy()
		expect(payload(res)).toMatchObject({ media_id: 'M1', format: 'photo' })
		expect(paths(graph)).toEqual([
			'GET /1234567',
			'GET /IG1/content_publishing_limit',
			'POST /IG1/media',
			'GET /C1',
			'POST /IG1/media_publish',
		])
		// The caption and picture come from the approved draft, as a public address.
		expect(bodyOf(graph, '/IG1/media')).toEqual({
			image_url: 'https://files.example.com/k/f1?sig=1',
			caption: 'A caption',
		})
		expect(bodyOf(graph, '/IG1/media_publish')).toEqual({ creation_id: 'C1' })
		expect(recordSendOutcome).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ provider: 'meta', sent: { kind: 'meta', approved: true } }),
		)
		expect(trackToolCalled).toHaveBeenCalledWith(
			expect.objectContaining({ tool: 'instagram_publish', outcome: 'success' }),
		)
		expect(JSON.stringify(res)).not.toContain(SYSTEM)
		expect(JSON.stringify(graph.mock.calls)).not.toContain(ADMIN)
	})

	it('builds a carousel from child containers and publishes the parent', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('instagram_post', ['f1', 'f2']))
		findCurrentApproval.mockResolvedValue({ id: 5, actorId: 'p', createdAt: new Date() })
		let n = 0
		const graph = fakeGraph(
			IG_ROUTES([
				when('POST', '/IG1/media', () => json({ id: `C${++n}` })),
				whenFields('status_code,status', () => json({ status_code: 'FINISHED' })),
				when('POST', '/IG1/media_publish', () => json({ id: 'M2' })),
			]),
		)
		const { client } = await connect({
			db: fakeDb(OBJ, [fileRow('f1', 'image/jpeg'), fileRow('f2', 'video/mp4')]),
			graph,
		})
		const res = await client.callTool({
			name: 'instagram_publish',
			arguments: { ...IG_ARGS, format: 'carousel' },
		})
		expect(payload(res)).toMatchObject({ media_id: 'M2', format: 'carousel' })
		const posts = graph.mock.calls
			.filter(
				([u, i]) =>
					(i as RequestInit)?.method === 'POST' &&
					new URL(String(u)).pathname.endsWith('/IG1/media'),
			)
			.map(([, i]) => JSON.parse(String((i as RequestInit).body)))
		expect(posts[0]).toMatchObject({ is_carousel_item: true, image_url: expect.any(String) })
		expect(posts[1]).toMatchObject({
			is_carousel_item: true,
			media_type: 'VIDEO',
			video_url: expect.any(String),
		})
		expect(posts[2]).toEqual({
			media_type: 'CAROUSEL',
			children: ['C1', 'C2'],
			caption: 'A caption',
		})
		expect(bodyOf(graph, '/IG1/media_publish')).toEqual({ creation_id: 'C3' })
	})

	it('refuses an unapproved post on Draft with no call to Meta, and says how to get it approved', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('instagram_post', ['f1']))
		findCurrentApproval.mockResolvedValue(null)
		const graph = fakeGraph([])
		const { client, trackToolCalled } = await connect({
			db: fakeDb(OBJ, [fileRow('f1', 'image/jpeg')]),
			graph,
		})
		const res = await client.callTool({ name: 'instagram_publish', arguments: IG_ARGS })
		expect(res.isError).toBe(true)
		expect(payload(res).error).toMatchObject({ code: 'NOT_APPROVED', refused_by: 'maskin' })
		expect(graph).not.toHaveBeenCalled()
		expect(recordSendOutcome).not.toHaveBeenCalled()
		expect(trackToolCalled).toHaveBeenCalledWith(
			expect.objectContaining({ outcome: 'refused_by_guard', errorCode: 'NOT_APPROVED' }),
		)
	})

	it('lets Full post as given and records that no person approved it', async () => {
		decideSend.mockResolvedValue('send_now')
		buildApprovalPreview.mockResolvedValue(previewOf('instagram_post', ['f1']))
		findCurrentApproval.mockResolvedValue(null)
		const graph = fakeGraph(
			IG_ROUTES([
				when('POST', '/IG1/media', () => json({ id: 'C1' })),
				whenFields('status_code,status', () => json({ status_code: 'FINISHED' })),
				when('POST', '/IG1/media_publish', () => json({ id: 'M1' })),
			]),
		)
		const { client } = await connect({
			db: fakeDb(OBJ, [fileRow('f1', 'image/jpeg')]),
			graph,
			level: 'read_write',
		})
		const res = await client.callTool({ name: 'instagram_publish', arguments: IG_ARGS })
		expect(res.isError).toBeFalsy()
		expect(recordAutoSent).toHaveBeenCalledOnce()
		expect(recordSendOutcome).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ sent: { kind: 'meta', approved: false } }),
		)
	})

	it('refuses a file written after the approval, and an approval with no time, with no call to Meta', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('instagram_post', ['f1']))
		const approvedAt = new Date('2026-12-01T10:00:00Z')
		const swapped = fileRow('f1', 'image/jpeg', 1000, new Date('2026-12-01T10:00:01Z'))
		for (const approval of [
			{ id: 5, actorId: 'p', createdAt: approvedAt },
			{ id: 5, actorId: 'p', createdAt: null },
		]) {
			findCurrentApproval.mockResolvedValue(approval)
			const graph = fakeGraph([])
			const { client } = await connect({ db: fakeDb(OBJ, [swapped]), graph })
			const res = await client.callTool({ name: 'instagram_publish', arguments: IG_ARGS })
			expect(payload(res).error).toMatchObject({ code: 'FILE_CHANGED', refused_by: 'maskin' })
			expect(payload(res).error.message).toContain('Nothing was posted')
			expect(graph).not.toHaveBeenCalled()
		}
	})

	it('refuses a PNG before Meta is asked for anything', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('instagram_post', ['f1']))
		findCurrentApproval.mockResolvedValue({ id: 5, actorId: 'p', createdAt: new Date() })
		const graph = fakeGraph([])
		const { client } = await connect({ db: fakeDb(OBJ, [fileRow('f1', 'image/png')]), graph })
		const res = await client.callTool({ name: 'instagram_publish', arguments: IG_ARGS })
		expect(payload(res).error).toMatchObject({ code: 'NOT_JPEG' })
		expect(graph).not.toHaveBeenCalled()
	})

	it('refuses the 101st post of the day from Instagram’s own counter, before uploading', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('instagram_post', ['f1']))
		findCurrentApproval.mockResolvedValue({ id: 5, actorId: 'p', createdAt: new Date() })
		const graph = fakeGraph([
			whenFields('instagram_business_account', () =>
				json({ instagram_business_account: { id: 'IG1' } }),
			),
			whenFields('quota_usage,config', () =>
				json({ data: [{ quota_usage: 100, config: { quota_total: 100 } }] }),
			),
		])
		const { client } = await connect({ db: fakeDb(OBJ, [fileRow('f1', 'image/jpeg')]), graph })
		const res = await client.callTool({ name: 'instagram_publish', arguments: IG_ARGS })
		expect(payload(res).error).toMatchObject({ code: 'DAILY_POST_LIMIT' })
		expect(paths(graph).some((p) => p.startsWith('POST'))).toBe(false)
		expect(recordSendOutcome).not.toHaveBeenCalled()
	})

	it('does not publish when Instagram rejects the media, and says what to check', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('instagram_post', ['f1']))
		findCurrentApproval.mockResolvedValue({ id: 5, actorId: 'p', createdAt: new Date() })
		const graph = fakeGraph(
			IG_ROUTES([
				when('POST', '/IG1/media', () => json({ id: 'C1' })),
				whenFields('status_code,status', () =>
					json({ status_code: 'ERROR', status: 'Bad aspect ratio' }),
				),
			]),
		)
		const { client } = await connect({ db: fakeDb(OBJ, [fileRow('f1', 'image/jpeg')]), graph })
		const res = await client.callTool({ name: 'instagram_publish', arguments: IG_ARGS })
		expect(payload(res).error.code).toBe('MEDIA_REJECTED')
		expect(paths(graph)).not.toContain('POST /IG1/media_publish')
		expect(recordSendOutcome).not.toHaveBeenCalled()
	})

	it('says nothing was posted when the media is still processing after the wait', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('instagram_post', ['f1']))
		findCurrentApproval.mockResolvedValue({ id: 5, actorId: 'p', createdAt: new Date() })
		const graph = fakeGraph(
			IG_ROUTES([
				when('POST', '/IG1/media', () => json({ id: 'C1' })),
				whenFields('status_code,status', () => json({ status_code: 'IN_PROGRESS' })),
			]),
		)
		const { client } = await connect({ db: fakeDb(OBJ, [fileRow('f1', 'image/jpeg')]), graph })
		const res = await client.callTool({ name: 'instagram_publish', arguments: IG_ARGS })
		expect(payload(res).error.code).toBe('MEDIA_NOT_READY')
		expect(paths(graph)).not.toContain('POST /IG1/media_publish')
	})

	it('refuses when file storage has no public address', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('instagram_post', ['f1']))
		findCurrentApproval.mockResolvedValue({ id: 5, actorId: 'p', createdAt: new Date() })
		const graph = fakeGraph(IG_ROUTES())
		const { client } = await connect({
			db: fakeDb(OBJ, [fileRow('f1', 'image/jpeg')]),
			graph,
			storageImpl: { presignDownload: async () => 'http://seaweedfs:8333/k/f1' },
		})
		const res = await client.callTool({ name: 'instagram_publish', arguments: IG_ARGS })
		expect(payload(res).error.code).toBe('FILE_NOT_PUBLIC')
		expect(paths(graph).some((p) => p.startsWith('POST'))).toBe(false)
	})

	it('reports a Meta error as an error from Meta and records no send', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('instagram_post', ['f1']))
		findCurrentApproval.mockResolvedValue({ id: 5, actorId: 'p', createdAt: new Date() })
		const graph = fakeGraph(
			IG_ROUTES([
				when('POST', '/IG1/media', () => json({ error: { code: 190, message: 'expired' } }, 400)),
			]),
		)
		const { client, trackToolCalled } = await connect({
			db: fakeDb(OBJ, [fileRow('f1', 'image/jpeg')]),
			graph,
		})
		const res = await client.callTool({ name: 'instagram_publish', arguments: IG_ARGS })
		expect(payload(res).error).toMatchObject({ kind: 'token_invalid', refused_by: 'meta' })
		expect(recordSendOutcome).not.toHaveBeenCalled()
		expect(trackToolCalled).toHaveBeenCalledWith(
			expect.objectContaining({ outcome: 'error_from_meta', errorCode: '190' }),
		)
	})

	it('refuses a draft of the wrong kind, an incomplete one and one already posted', async () => {
		const graph = fakeGraph([])
		buildApprovalPreview.mockResolvedValue(previewOf('facebook_post', []))
		let { client } = await connect({ db: fakeDb(OBJ, []), graph })
		expect(
			payload(await client.callTool({ name: 'instagram_publish', arguments: IG_ARGS })).error.code,
		).toBe('WRONG_KIND')
		buildApprovalPreview.mockResolvedValue(previewOf('instagram_post', [], ['A picture']))
		;({ client } = await connect({ db: fakeDb(OBJ, []), graph }))
		expect(
			payload(await client.callTool({ name: 'instagram_publish', arguments: IG_ARGS })).error.code,
		).toBe('DRAFT_INCOMPLETE')
		buildApprovalPreview.mockResolvedValue(previewOf('instagram_post', ['f1']))
		hasDelivered.mockResolvedValue(true)
		;({ client } = await connect({ db: fakeDb(OBJ, [fileRow('f1', 'image/jpeg')]), graph }))
		expect(
			payload(await client.callTool({ name: 'instagram_publish', arguments: IG_ARGS })).error.code,
		).toBe('ALREADY_POSTED')
		expect(graph).not.toHaveBeenCalled()
	})

	it('posts text to the Page with a Page token made from the system token', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('facebook_post', []))
		findCurrentApproval.mockResolvedValue({ id: 5, actorId: 'p', createdAt: new Date() })
		const graph = fakeGraph([
			whenFields('access_token', () => json({ access_token: PAGE_TOKEN })),
			when('POST', '/1234567/feed', () => json({ id: '1234567_99' })),
		])
		const { client } = await connect({ db: fakeDb(OBJ, []), graph })
		const res = await client.callTool({
			name: 'page_publish',
			arguments: { object_id: OBJECT, page_id: '1234567', format: 'post' },
		})
		expect(payload(res)).toMatchObject({ post_id: '1234567_99', format: 'post' })
		const [lookup, feed] = graph.mock.calls.map(([, i]) => i as RequestInit)
		expect(lookup?.headers).toMatchObject({ Authorization: `Bearer ${SYSTEM}` })
		expect(feed?.headers).toMatchObject({ Authorization: `Bearer ${PAGE_TOKEN}` })
		expect(JSON.parse(String(feed?.body))).toEqual({ message: 'A caption' })
		expect(recordSendOutcome).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ sent: { kind: 'meta', approved: true } }),
		)
	})

	it('posts a photo and a video to the Page from public addresses', async () => {
		findCurrentApproval.mockResolvedValue({ id: 5, actorId: 'p', createdAt: new Date() })
		for (const [format, mime, suffix, key] of [
			['photo', 'image/png', '/photos', 'url'],
			['video', 'video/mp4', '/videos', 'file_url'],
		] as const) {
			buildApprovalPreview.mockResolvedValue(previewOf('facebook_post', ['f1']))
			const graph = fakeGraph([
				whenFields('access_token', () => json({ access_token: PAGE_TOKEN })),
				when('POST', `/1234567${suffix}`, () => json({ id: 'P1' })),
			])
			const { client } = await connect({ db: fakeDb(OBJ, [fileRow('f1', mime)]), graph })
			const res = await client.callTool({
				name: 'page_publish',
				arguments: { object_id: OBJECT, page_id: '1234567', format },
			})
			expect(payload(res)).toMatchObject({ post_id: 'P1' })
			expect(bodyOf(graph, suffix)[key]).toBe('https://files.example.com/k/f1?sig=1')
		}
	})

	it('posts a reel in three steps: start, hand over the file address, finish', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('facebook_post', ['f1']))
		findCurrentApproval.mockResolvedValue({ id: 5, actorId: 'p', createdAt: new Date() })
		let phase = 0
		const graph = fakeGraph([
			whenFields('access_token', () => json({ access_token: PAGE_TOKEN })),
			(u, init) =>
				u.hostname === 'rupload.facebook.com' && init?.method === 'POST'
					? json({ success: true })
					: undefined,
			when('POST', '/1234567/video_reels', () =>
				++phase === 1
					? json({ video_id: 'V1', upload_url: 'https://rupload.facebook.com/video-upload/V1' })
					: json({ success: true }),
			),
		])
		const { client } = await connect({ db: fakeDb(OBJ, [fileRow('f1', 'video/mp4')]), graph })
		const res = await client.callTool({
			name: 'page_publish',
			arguments: { object_id: OBJECT, page_id: '1234567', format: 'reel' },
		})
		expect(payload(res)).toMatchObject({ post_id: 'V1', format: 'reel' })
		const calls = graph.mock.calls.map(([u, i]) => ({
			url: new URL(String(u)),
			init: i as RequestInit,
		}))
		const upload = calls.find((c) => c.url.hostname === 'rupload.facebook.com')
		expect(upload?.init.headers).toMatchObject({
			file_url: 'https://files.example.com/k/f1?sig=1',
			Authorization: `OAuth ${PAGE_TOKEN}`,
		})
		const finish = calls.filter((c) => c.url.pathname.endsWith('/video_reels'))[1]
		expect(JSON.parse(String(finish?.init.body))).toMatchObject({
			upload_phase: 'finish',
			video_id: 'V1',
			video_state: 'PUBLISHED',
		})
	})

	it('keeps a Read agent from publishing', async () => {
		const graph = fakeGraph([])
		const { client } = await connect({ db: fakeDb(OBJ, []), graph, level: 'read' })
		const res = await client.callTool({
			name: 'page_publish',
			arguments: { object_id: OBJECT, page_id: '1234567', format: 'post' },
		})
		expect(res.isError).toBe(true)
		expect(graph).not.toHaveBeenCalled()
		expect(buildApprovalPreview).not.toHaveBeenCalled()
	})
})
