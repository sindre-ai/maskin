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
// The claim itself needs a real database; test/integration/meta-send-claim.test.ts proves it.
const claimMetaSend = vi.hoisted(() => vi.fn(async () => true))
const settleMetaSend = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../../../../lib/integrations/providers/meta/send-claim', async (orig) => ({
	...(await orig<typeof import('../../../../../lib/integrations/providers/meta/send-claim')>()),
	claimMetaSend,
	settleMetaSend,
	metaSendState: vi.fn(async () => null),
}))

import { flatLevels } from '../../../../../lib/integrations/agent-access'
import type { MetaCredentials } from '../../../../../lib/integrations/providers/meta/credentials'
import {
	type MetaMcpContext,
	createMetaMcpServer,
} from '../../../../../lib/integrations/providers/meta/mcp-server'
import { HOUR_MS } from '../../../../../lib/integrations/providers/meta/window'
import { gateMcpServer } from '../../../../../lib/integrations/tool-gate'
import { classifyLevel, classifyTool } from '../../../../../lib/integrations/tool-kinds'

const SYSTEM = 'SYSTEM-TOKEN-SECRET-VALUE-0001'
const PAGE_TOKEN = 'PAGE-TOKEN'
const OBJECT = '11111111-1111-4111-8111-111111111111'
const credentials: MetaCredentials = {
	appId: '111',
	appSecret: 'app-secret-value',
	verifyToken: 'v',
	system: { token: SYSTEM, expiresAt: null, checkedAt: Date.now() },
	admin: { token: 'ADMIN-TOKEN-SECRET-VALUE-0002', expiresAt: null, checkedAt: Date.now() },
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const ago = (hours: number) => new Date(Date.now() - hours * HOUR_MS)

const fakeDb = (object: unknown) =>
	({
		select: () => ({
			from: () => ({ where: () => ({ limit: async () => [object] }) }),
		}),
	}) as unknown as Database

const draftObject = (metadata: Record<string, unknown>) => ({
	id: OBJECT,
	type: 'task',
	status: 'todo',
	workspaceId: 'ws-1',
	content: 'x',
	metadata,
})
const previewOf = (kind: string, body = 'Hej, tak for din besked.', missing: string[] = []) => ({
	kind,
	body,
	missing,
	content_hash: 'hash-1',
})

type Route = (url: URL, init: RequestInit | undefined) => Response | undefined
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
const PAGE_TOKEN_ROUTE = whenFields('access_token', () => json({ access_token: PAGE_TOKEN }))

async function connect(opts: {
	object: unknown
	graph: ReturnType<typeof fakeGraph>
	level?: 'draft' | 'read_write' | 'read'
	lastCustomerMessage?: MetaMcpContext['lastCustomerMessage']
}) {
	const trackToolCalled = vi.fn(async () => undefined)
	const ctx: MetaMcpContext = {
		db: fakeDb(opts.object),
		workspaceId: 'ws-1',
		actorId: 'agent-1',
		sessionId: 'sess-1',
		integrationId: 'int-1',
		loadCredentials: async () => credentials,
		fetchImpl: opts.graph as unknown as typeof fetch,
		lastCustomerMessage: opts.lastCustomerMessage,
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
const bodyOf = (graph: ReturnType<typeof fakeGraph>, suffix: string) => {
	const call = graph.mock.calls.find(([u]) => new URL(String(u)).pathname.endsWith(suffix))
	return JSON.parse(String((call?.[1] as RequestInit).body))
}

const MESSENGER = { channel: 'messenger', recipient: 'PSID9', account_id: '1234567' }
const approved = () =>
	findCurrentApproval.mockResolvedValue({ id: 5, actorId: 'person-1', createdAt: new Date() })

describe('Meta reply tools', () => {
	beforeEach(() => {
		buildApprovalPreview.mockReset()
		findCurrentApproval.mockReset()
		hasDelivered.mockResolvedValue(false)
		decideSend.mockReset()
		decideSend.mockResolvedValue('needs_approval')
		recordAutoSent.mockClear()
		recordSendOutcome.mockClear()
		claimMetaSend.mockReset()
		claimMetaSend.mockResolvedValue(true)
		settleMetaSend.mockClear()
	})

	it('puts replies at Draft, lists at Read, hide and delete at Full', () => {
		for (const t of [
			'messenger_reply',
			'instagram_dm_reply',
			'whatsapp_send',
			'instagram_comment_reply',
			'page_comment_reply',
		]) {
			expect(classifyLevel('meta', t, undefined)).toBe('draft')
		}
		for (const t of [
			'whatsapp_templates_list',
			'messenger_conversations_list',
			'instagram_conversations_list',
			'instagram_comments_list',
			'page_comments_list',
		]) {
			expect(classifyTool('meta', t, undefined)).toBe('read')
		}
		for (const t of [
			'instagram_comment_hide',
			'instagram_comment_delete',
			'page_comment_hide',
			'page_comment_delete',
		]) {
			expect(classifyLevel('meta', t, undefined)).toBe('full')
		}
	})

	it('replies on Messenger inside 24 hours as a RESPONSE, from the approved draft', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('meta_dm'))
		approved()
		const graph = fakeGraph([
			PAGE_TOKEN_ROUTE,
			when('POST', '/1234567/messages', () => json({ message_id: 'm_9' })),
		])
		const { client, trackToolCalled } = await connect({
			object: draftObject(MESSENGER),
			graph,
			lastCustomerMessage: async () => ago(2),
		})
		const res = await client.callTool({ name: 'messenger_reply', arguments: { object_id: OBJECT } })
		expect(payload(res)).toMatchObject({ message_id: 'm_9', used_human_agent_tag: false })
		expect(bodyOf(graph, '/1234567/messages')).toEqual({
			recipient: { id: 'PSID9' },
			message: { text: 'Hej, tak for din besked.' },
			messaging_type: 'RESPONSE',
		})
		const sentCall = graph.mock.calls.find(([u]) =>
			new URL(String(u)).pathname.endsWith('/messages'),
		)
		expect((sentCall?.[1] as RequestInit).headers).toMatchObject({
			Authorization: `Bearer ${PAGE_TOKEN}`,
		})
		expect(recordSendOutcome).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ sent: { kind: 'meta', approved: true } }),
		)
		expect(trackToolCalled).toHaveBeenCalledWith(
			expect.objectContaining({ tool: 'messenger_reply', outcome: 'success' }),
		)
	})

	it('uses the Human Agent tag between 24 hours and 7 days, and refuses after 7 days with no call to send', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('meta_dm'))
		approved()
		const tagged = fakeGraph([
			PAGE_TOKEN_ROUTE,
			when('POST', '/1234567/messages', () => json({ message_id: 'm_1' })),
		])
		let { client } = await connect({
			object: draftObject({ ...MESSENGER, channel: 'instagram' }),
			graph: tagged,
			lastCustomerMessage: async () => ago(50),
		})
		const res = await client.callTool({
			name: 'instagram_dm_reply',
			arguments: { object_id: OBJECT },
		})
		expect(payload(res).used_human_agent_tag).toBe(true)
		expect(bodyOf(tagged, '/1234567/messages')).toMatchObject({
			messaging_type: 'MESSAGE_TAG',
			tag: 'HUMAN_AGENT',
		})

		const closed = fakeGraph([])
		;({ client } = await connect({
			object: draftObject(MESSENGER),
			graph: closed,
			lastCustomerMessage: async () => ago(24 * 8),
		}))
		const refused = await client.callTool({
			name: 'messenger_reply',
			arguments: { object_id: OBJECT },
		})
		expect(payload(refused).error).toMatchObject({ code: 'WINDOW_CLOSED', refused_by: 'maskin' })
		expect(closed).not.toHaveBeenCalled()
	})

	it('refuses a customer who never wrote, and a draft for another channel', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('meta_dm'))
		approved()
		const graph = fakeGraph([])
		let { client } = await connect({
			object: draftObject(MESSENGER),
			graph,
			lastCustomerMessage: async () => null,
		})
		expect(
			payload(await client.callTool({ name: 'messenger_reply', arguments: { object_id: OBJECT } }))
				.error.code,
		).toBe('NO_CUSTOMER_MESSAGE')
		;({ client } = await connect({
			object: draftObject({ ...MESSENGER, channel: 'whatsapp' }),
			graph,
			lastCustomerMessage: async () => ago(1),
		}))
		expect(
			payload(await client.callTool({ name: 'messenger_reply', arguments: { object_id: OBJECT } }))
				.error.code,
		).toBe('WRONG_CHANNEL')
		expect(graph).not.toHaveBeenCalled()
	})

	it('falls back to Meta’s conversation when our events have no message from the customer', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('meta_dm'))
		approved()
		const graph = fakeGraph([
			PAGE_TOKEN_ROUTE,
			(u) =>
				u.pathname.endsWith('/1234567/conversations')
					? json({
							data: [
								{
									messages: {
										data: [
											{ created_time: ago(1).toISOString(), from: { id: '1234567' } },
											{ created_time: ago(3).toISOString(), from: { id: 'PSID9' } },
										],
									},
								},
							],
						})
					: undefined,
			when('POST', '/1234567/messages', () => json({ message_id: 'm_2' })),
		])
		// No override: events are read from the (fake) database, which has none, then Graph is asked.
		const db = {
			select: () => ({
				from: () => ({
					where: () => ({
						limit: async () => [draftObject(MESSENGER)],
						orderBy: () => ({ limit: async () => [] }),
					}),
				}),
			}),
		} as unknown as Database
		const trackToolCalled = vi.fn(async () => undefined)
		const ctx: MetaMcpContext = {
			db,
			workspaceId: 'ws-1',
			actorId: 'agent-1',
			integrationId: 'int-1',
			loadCredentials: async () => credentials,
			fetchImpl: graph as unknown as typeof fetch,
			trackToolCalled,
		}
		const server = createMetaMcpServer(ctx)
		const client = new Client({ name: 'c', version: '0.0.0' })
		const [a, b] = InMemoryTransport.createLinkedPair()
		await Promise.all([server.connect(a), client.connect(b)])
		const res = await client.callTool({ name: 'messenger_reply', arguments: { object_id: OBJECT } })
		expect(payload(res)).toMatchObject({ message_id: 'm_2', used_human_agent_tag: false })
		const lookup = graph.mock.calls.find(([u]) =>
			new URL(String(u)).pathname.endsWith('/conversations'),
		)
		expect(new URL(String(lookup?.[0])).searchParams.get('user_id')).toBe('PSID9')
	})

	it('sends WhatsApp text inside the window and an approved template outside it', async () => {
		approved()
		const WA = { channel: 'whatsapp', recipient: 'BSUID.1', account_id: '5550001' }
		buildApprovalPreview.mockResolvedValue(previewOf('meta_dm', 'Din ordre er klar.'))
		const text = fakeGraph([
			when('POST', '/5550001/messages', () => json({ messages: [{ id: 'wamid.1' }] })),
		])
		let { client } = await connect({
			object: draftObject(WA),
			graph: text,
			lastCustomerMessage: async () => ago(3),
		})
		expect(
			payload(await client.callTool({ name: 'whatsapp_send', arguments: { object_id: OBJECT } })),
		).toMatchObject({ message_id: 'wamid.1', template: false })
		expect(bodyOf(text, '/5550001/messages')).toEqual({
			messaging_product: 'whatsapp',
			to: 'BSUID.1',
			type: 'text',
			text: { body: 'Din ordre er klar.', preview_url: false },
		})

		const refusedGraph = fakeGraph([])
		;({ client } = await connect({
			object: draftObject(WA),
			graph: refusedGraph,
			lastCustomerMessage: async () => ago(30),
		}))
		const refused = await client.callTool({
			name: 'whatsapp_send',
			arguments: { object_id: OBJECT },
		})
		expect(payload(refused).error.code).toBe('WINDOW_CLOSED')
		expect(payload(refused).error.message).toContain('template')
		expect(refusedGraph).not.toHaveBeenCalled()

		const tpl = fakeGraph([
			when('POST', '/5550001/messages', () => json({ messages: [{ id: 'wamid.2' }] })),
		])
		const withTemplate = {
			...WA,
			template_name: 'order_ready',
			template_language: 'da',
			template_variables: 'Mette | 4711',
		}
		;({ client } = await connect({
			object: draftObject(withTemplate),
			graph: tpl,
			lastCustomerMessage: async () => ago(30),
		}))
		expect(
			payload(await client.callTool({ name: 'whatsapp_send', arguments: { object_id: OBJECT } })),
		).toMatchObject({ template: true })
		expect(bodyOf(tpl, '/5550001/messages')).toEqual({
			messaging_product: 'whatsapp',
			to: 'BSUID.1',
			type: 'template',
			template: {
				name: 'order_ready',
				language: { code: 'da' },
				components: [
					{
						type: 'body',
						parameters: [
							{ type: 'text', text: 'Mette' },
							{ type: 'text', text: '4711' },
						],
					},
				],
			},
		})
	})

	it('refuses an unapproved reply on Draft with no call to Meta', async () => {
		buildApprovalPreview.mockResolvedValue(previewOf('meta_dm'))
		findCurrentApproval.mockResolvedValue(null)
		const graph = fakeGraph([])
		const { client, trackToolCalled } = await connect({
			object: draftObject(MESSENGER),
			graph,
			lastCustomerMessage: async () => ago(1),
		})
		const res = await client.callTool({ name: 'messenger_reply', arguments: { object_id: OBJECT } })
		expect(payload(res).error.code).toBe('NOT_APPROVED')
		expect(graph).not.toHaveBeenCalled()
		expect(recordSendOutcome).not.toHaveBeenCalled()
		expect(trackToolCalled).toHaveBeenCalledWith(
			expect.objectContaining({ outcome: 'refused_by_guard' }),
		)
	})

	it('lets Full send as given and records that no person approved', async () => {
		decideSend.mockResolvedValue('send_now')
		buildApprovalPreview.mockResolvedValue(previewOf('meta_dm'))
		findCurrentApproval.mockResolvedValue(null)
		const graph = fakeGraph([
			PAGE_TOKEN_ROUTE,
			when('POST', '/1234567/messages', () => json({ message_id: 'm_3' })),
		])
		const { client } = await connect({
			object: draftObject(MESSENGER),
			graph,
			level: 'read_write',
			lastCustomerMessage: async () => ago(1),
		})
		await client.callTool({ name: 'messenger_reply', arguments: { object_id: OBJECT } })
		expect(recordAutoSent).toHaveBeenCalledOnce()
		expect(recordSendOutcome).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ sent: { kind: 'meta', approved: false } }),
		)
	})

	describe('send claim', () => {
		const dmGraph = (answer: () => Response) =>
			fakeGraph([PAGE_TOKEN_ROUTE, when('POST', '/1234567/messages', answer)])
		const sendDm = async (graph: ReturnType<typeof fakeGraph>, level?: 'draft' | 'read_write') => {
			const { client } = await connect({
				object: draftObject(MESSENGER),
				graph,
				level,
				lastCustomerMessage: async () => ago(1),
			})
			return client.callTool({ name: 'messenger_reply', arguments: { object_id: OBJECT } })
		}
		const sendCalls = (graph: ReturnType<typeof fakeGraph>) =>
			graph.mock.calls.filter(([, init]) => init?.method === 'POST')

		it('does not send, and writes no audit row, when another call holds the claim', async () => {
			decideSend.mockResolvedValue('send_now')
			buildApprovalPreview.mockResolvedValue(previewOf('meta_dm'))
			findCurrentApproval.mockResolvedValue(null)
			claimMetaSend.mockResolvedValue(false)
			const graph = dmGraph(() => json({ message_id: 'm_x' }))
			const res = await sendDm(graph, 'read_write')
			expect(payload(res).error.code).toBe('SEND_CLAIMED')
			expect(sendCalls(graph)).toHaveLength(0)
			expect(recordAutoSent).not.toHaveBeenCalled()
			expect(recordSendOutcome).not.toHaveBeenCalled()
		})

		it('claims under the approval id, and under the content for an unapproved send', async () => {
			approved()
			buildApprovalPreview.mockResolvedValue(previewOf('meta_dm'))
			await sendDm(dmGraph(() => json({ message_id: 'm_1' })))
			expect(claimMetaSend).toHaveBeenLastCalledWith(
				expect.anything(),
				expect.objectContaining({ key: 'approval:5' }),
			)
			decideSend.mockResolvedValue('send_now')
			findCurrentApproval.mockResolvedValue(null)
			await sendDm(
				dmGraph(() => json({ message_id: 'm_2' })),
				'read_write',
			)
			expect(claimMetaSend).toHaveBeenLastCalledWith(
				expect.anything(),
				expect.objectContaining({ key: 'direct:hash-1' }),
			)
		})

		it('keeps the claim locked as unknown when Meta cannot be reached', async () => {
			approved()
			buildApprovalPreview.mockResolvedValue(previewOf('meta_dm'))
			const res = await sendDm(
				dmGraph(() => {
					throw new Error('timeout')
				}),
			)
			expect(settleMetaSend).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'unknown')
			expect(payload(res).error.message).toMatch(/may or may not have delivered/)
			expect(recordSendOutcome).not.toHaveBeenCalled()
		})

		it('keeps the claim locked as unknown after a Meta server error', async () => {
			approved()
			buildApprovalPreview.mockResolvedValue(previewOf('meta_dm'))
			await sendDm(dmGraph(() => json({ error: { code: 2, message: 'x' } }, 503)))
			expect(settleMetaSend).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'unknown')
		})

		it('frees the claim when Meta refuses the request, so the approval can be used again', async () => {
			approved()
			buildApprovalPreview.mockResolvedValue(previewOf('meta_dm'))
			await sendDm(dmGraph(() => json({ error: { code: 100, message: 'bad recipient' } }, 400)))
			expect(settleMetaSend).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'released')
		})

		it('does not claim when a guard refuses first', async () => {
			approved()
			buildApprovalPreview.mockResolvedValue(previewOf('meta_dm'))
			const { client } = await connect({
				object: draftObject(MESSENGER),
				graph: dmGraph(() => json({ message_id: 'm_x' })),
				lastCustomerMessage: async () => ago(24 * 8),
			})
			await client.callTool({ name: 'messenger_reply', arguments: { object_id: OBJECT } })
			expect(claimMetaSend).not.toHaveBeenCalled()
		})

		it('claims before a WhatsApp send and a comment reply too', async () => {
			approved()
			buildApprovalPreview.mockResolvedValue(previewOf('meta_comment_reply', 'Tak!'))
			claimMetaSend.mockResolvedValue(false)
			const ig = fakeGraph([when('POST', '/C1/replies', () => json({ id: 'R1' }))])
			const { client } = await connect({
				object: draftObject({ channel: 'instagram', comment_id: 'C1' }),
				graph: ig,
			})
			const res = await client.callTool({
				name: 'instagram_comment_reply',
				arguments: { object_id: OBJECT },
			})
			expect(payload(res).error.code).toBe('SEND_CLAIMED')
			expect(sendCalls(ig)).toHaveLength(0)

			buildApprovalPreview.mockResolvedValue(previewOf('meta_dm'))
			const wa = fakeGraph([
				when('POST', '/555/messages', () => json({ messages: [{ id: 'w1' }] })),
			])
			const waClient = await connect({
				object: draftObject({ channel: 'whatsapp', recipient: '4512345678', account_id: '555' }),
				graph: wa,
				lastCustomerMessage: async () => ago(1),
			})
			const waRes = await waClient.client.callTool({
				name: 'whatsapp_send',
				arguments: { object_id: OBJECT },
			})
			expect(payload(waRes).error.code).toBe('SEND_CLAIMED')
			expect(sendCalls(wa)).toHaveLength(0)
		})
	})

	it('replies to an Instagram comment with the system token and to a Page comment with a Page token', async () => {
		approved()
		buildApprovalPreview.mockResolvedValue(previewOf('meta_comment_reply', 'Tak!'))
		const ig = fakeGraph([when('POST', '/C1/replies', () => json({ id: 'R1' }))])
		let { client } = await connect({
			object: draftObject({ channel: 'instagram', comment_id: 'C1' }),
			graph: ig,
		})
		expect(
			payload(
				await client.callTool({
					name: 'instagram_comment_reply',
					arguments: { object_id: OBJECT },
				}),
			).reply_id,
		).toBe('R1')
		expect(bodyOf(ig, '/C1/replies')).toEqual({ message: 'Tak!' })
		expect((ig.mock.calls[0]?.[1] as RequestInit).headers).toMatchObject({
			Authorization: `Bearer ${SYSTEM}`,
		})

		const page = fakeGraph([
			PAGE_TOKEN_ROUTE,
			when('POST', '/PC1/comments', () => json({ id: 'R2' })),
		])
		;({ client } = await connect({
			object: draftObject({ channel: 'facebook_page', comment_id: 'PC1' }),
			graph: page,
		}))
		expect(
			payload(
				await client.callTool({
					name: 'page_comment_reply',
					arguments: { object_id: OBJECT, page_id: '1234567' },
				}),
			).reply_id,
		).toBe('R2')
		expect((page.mock.calls[1]?.[1] as RequestInit).headers).toMatchObject({
			Authorization: `Bearer ${PAGE_TOKEN}`,
		})
	})

	it('hides and deletes comments on both surfaces, and needs the Page for a Page comment', async () => {
		const graph = fakeGraph([
			PAGE_TOKEN_ROUTE,
			when('POST', '/C1', () => json({ success: true })),
			when('DELETE', '/C1', () => json({ success: true })),
		])
		const { client } = await connect({ object: null, graph, level: 'read_write' })
		const hide = await client.callTool({
			name: 'instagram_comment_hide',
			arguments: { comment_id: 'C1' },
		})
		expect(payload(hide)).toMatchObject({ hidden: true })
		expect(bodyOf(graph, '/C1')).toEqual({ hide: true })
		const unhide = await client.callTool({
			name: 'page_comment_hide',
			arguments: { comment_id: 'C1', hidden: false, page_id: '1234567' },
		})
		expect(payload(unhide)).toMatchObject({ hidden: false })
		const del = await client.callTool({
			name: 'instagram_comment_delete',
			arguments: { comment_id: 'C1' },
		})
		expect(payload(del)).toMatchObject({ deleted: true })
		const noPage = await client.callTool({
			name: 'page_comment_delete',
			arguments: { comment_id: 'C1' },
		})
		expect(noPage.isError).toBe(true)
	})

	it('keeps a Draft agent from hiding or deleting, and a Read agent from replying', async () => {
		const graph = fakeGraph([])
		const draft = await connect({ object: null, graph, level: 'draft' })
		expect(
			(
				await draft.client.callTool({
					name: 'instagram_comment_delete',
					arguments: { comment_id: 'C1' },
				})
			).isError,
		).toBe(true)
		const read = await connect({ object: null, graph, level: 'read' })
		expect(
			(await read.client.callTool({ name: 'messenger_reply', arguments: { object_id: OBJECT } }))
				.isError,
		).toBe(true)
		expect(graph).not.toHaveBeenCalled()
	})

	it('lists comments, conversations and templates as plain lists on the system or Page token', async () => {
		const graph = fakeGraph([
			PAGE_TOKEN_ROUTE,
			(u) =>
				u.pathname.endsWith('/C9/comments') ||
				u.pathname.endsWith('/1234567/conversations') ||
				u.pathname.endsWith('/777001/message_templates')
					? json({ data: [{ id: '1' }], paging: { cursors: { after: 'A' }, next: 'x' } })
					: undefined,
		])
		const { client } = await connect({ object: null, graph, level: 'read' })
		const expected = { items: [{ id: '1' }], has_more: true, next_after: 'A' }
		expect(
			payload(
				await client.callTool({ name: 'instagram_comments_list', arguments: { media_id: 'C9' } }),
			),
		).toEqual(expected)
		expect(
			payload(
				await client.callTool({
					name: 'messenger_conversations_list',
					arguments: { page_id: '1234567' },
				}),
			),
		).toEqual(expected)
		expect(
			payload(
				await client.callTool({
					name: 'whatsapp_templates_list',
					arguments: { waba_id: '777001' },
				}),
			),
		).toEqual(expected)
	})
})
