import type { Database } from '@maskin/db'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../../../lib/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('../../../../../lib/events/record-event', () => ({ recordEvent: vi.fn() }))
const checkAccessChangeApproval = vi.hoisted(() => vi.fn())
vi.mock('../../../../../lib/integrations/providers/meta/access-change', () => ({
	checkAccessChangeApproval,
}))
const claimAccessApproval = vi.hoisted(() => vi.fn(async () => true))
const releaseAccessApproval = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../../../../lib/integrations/providers/meta/access-claim', () => ({
	claimAccessApproval,
	releaseAccessApproval,
}))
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
import { classifyLevel, classifyTool } from '../../../../../lib/integrations/tool-kinds'

const SYSTEM = 'SYSTEM-TOKEN-SECRET-VALUE-0001'
const ADMIN = 'ADMIN-TOKEN-SECRET-VALUE-0002'
const PAGE_TOKEN = 'PAGE-TOKEN-FROM-ADMIN'
const OBJECT = '11111111-1111-4111-8111-111111111111'

const credentials: MetaCredentials = {
	appId: '111',
	appSecret: 'app-secret-value',
	verifyToken: 'v',
	system: { token: SYSTEM, expiresAt: null, checkedAt: Date.now() },
	admin: { token: ADMIN, expiresAt: null, checkedAt: Date.now() },
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

/** A stand-in for Graph: the Page token lookup, then whatever `then` answers. */
function fakeGraph(then: () => Response) {
	return vi.fn(async (url: URL | string | Request, init?: RequestInit) => {
		const u = new URL(String(url))
		if (u.searchParams.get('fields') === 'access_token') return json({ access_token: PAGE_TOKEN })
		void init
		return then()
	})
}

async function connect(fetchImpl: typeof fetch, level: 'read' | 'draft' | 'read_write' = 'draft') {
	const trackToolCalled = vi.fn(async () => undefined)
	const ctx: MetaMcpContext = {
		db: {} as Database,
		workspaceId: 'ws-1',
		actorId: 'agent-1',
		sessionId: 'sess-1',
		integrationId: 'int-1',
		loadCredentials: async () => credentials,
		fetchImpl,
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
			levels: flatLevels(level),
		}),
	)
	const client = new Client({ name: 'c', version: '0.0.0' })
	const [a, b] = InMemoryTransport.createLinkedPair()
	await Promise.all([server.connect(a), client.connect(b)])
	return { client, trackToolCalled }
}

const payload = (r: Awaited<ReturnType<Client['callTool']>>) =>
	JSON.parse((r.content as Array<{ text: string }>)[0].text)

const ASSIGN = {
	object_id: OBJECT,
	page_id: '1234567',
	user: '777000111',
	tasks: ['MODERATE', 'CREATE_CONTENT'],
}

const calls = (f: ReturnType<typeof fakeGraph>) =>
	f.mock.calls.map(([url, init]) => ({
		url: new URL(String(url)),
		init: init as RequestInit | undefined,
	}))

describe('Meta people and assets tools', () => {
	beforeEach(() => {
		checkAccessChangeApproval.mockReset()
		recordSendOutcome.mockClear()
		claimAccessApproval.mockReset()
		claimAccessApproval.mockResolvedValue(true)
		releaseAccessApproval.mockClear()
	})

	it('puts reads at Read, the three access changes at Draft and Page info edit at Full', () => {
		for (const t of [
			'page_info_read',
			'page_role_list',
			'business_people_list',
			'business_assets_list',
			'system_users_list',
		]) {
			expect(classifyTool('meta', t, undefined)).toBe('read')
		}
		for (const t of ['page_role_assign', 'page_role_remove', 'business_person_invite']) {
			expect(classifyLevel('meta', t, undefined)).toBe('draft')
		}
		expect(classifyLevel('meta', 'page_info_edit', undefined)).toBe('full')
	})

	it('refuses an access change nobody approved, even for an agent on Full, and calls Meta not at all', async () => {
		checkAccessChangeApproval.mockResolvedValue({
			ok: false,
			reason: 'NOT_APPROVED',
			message: 'No person approved.',
		})
		const graph = fakeGraph(() => json({ success: true }))
		const { client, trackToolCalled } = await connect(
			graph as unknown as typeof fetch,
			'read_write',
		)
		for (const [name, args] of [
			['page_role_assign', ASSIGN],
			['page_role_remove', { object_id: OBJECT, page_id: '1234567', user: '777000111' }],
			[
				'business_person_invite',
				{ object_id: OBJECT, email: 'a@example.dk', role: 'EMPLOYEE', business_id: '99999' },
			],
		] as const) {
			const res = await client.callTool({ name, arguments: args })
			expect(res.isError).toBe(true)
			expect(payload(res).error).toMatchObject({
				code: 'ACCESS_CHANGE_NOT_APPROVED',
				refused_by: 'maskin',
			})
		}
		expect(graph).not.toHaveBeenCalled()
		expect(recordSendOutcome).not.toHaveBeenCalled()
		expect(trackToolCalled).toHaveBeenCalledTimes(3)
		for (const [event] of trackToolCalled.mock.calls) {
			expect(event).toMatchObject({ provider: 'meta', outcome: 'refused_by_guard' })
		}
	})

	it('checks the approval against exactly the change asked for', async () => {
		checkAccessChangeApproval.mockResolvedValue({
			ok: false,
			reason: 'CHANGE_MISMATCH',
			message: 'x',
		})
		const { client } = await connect(fakeGraph(() => json({})) as unknown as typeof fetch)
		await client.callTool({ name: 'page_role_assign', arguments: ASSIGN })
		expect(checkAccessChangeApproval).toHaveBeenCalledWith(expect.anything(), {
			workspaceId: 'ws-1',
			objectId: OBJECT,
			change: {
				action: 'page_role_assign',
				target: '777000111',
				role: 'MODERATE,CREATE_CONTENT',
				asset: '1234567',
			},
		})
	})

	it('assigns the role on the admin token, never the system token, and marks the approval used', async () => {
		checkAccessChangeApproval.mockResolvedValue({
			ok: true,
			approvalId: 7,
			approvedBy: 'person-1',
			object: { id: OBJECT, type: 'task', status: 'todo' },
		})
		const graph = fakeGraph(() => json({ success: true }))
		const { client, trackToolCalled } = await connect(graph as unknown as typeof fetch)
		const res = await client.callTool({ name: 'page_role_assign', arguments: ASSIGN })
		expect(res.isError).toBeFalsy()
		expect(payload(res)).toMatchObject({ assigned: true, success: true })

		const [lookup, post] = calls(graph)
		expect(lookup?.init?.headers).toMatchObject({ Authorization: `Bearer ${ADMIN}` })
		expect(post?.url.pathname).toMatch(/\/1234567\/assigned_users$/)
		expect(post?.init?.method).toBe('POST')
		expect(post?.init?.headers).toMatchObject({ Authorization: `Bearer ${PAGE_TOKEN}` })
		expect(JSON.parse(String(post?.init?.body))).toEqual({
			user: '777000111',
			tasks: ['MODERATE', 'CREATE_CONTENT'],
		})
		expect(JSON.stringify(graph.mock.calls)).not.toContain(SYSTEM)

		expect(recordSendOutcome).toHaveBeenCalledOnce()
		expect(trackToolCalled).toHaveBeenCalledWith(
			expect.objectContaining({ tool: 'page_role_assign', outcome: 'success', errorCode: null }),
		)
		// No token or secret reaches the agent.
		for (const secret of [SYSTEM, ADMIN, PAGE_TOKEN, 'app-secret-value']) {
			expect(JSON.stringify(res)).not.toContain(secret)
		}
	})

	it('removes a role with DELETE and the user as a query parameter', async () => {
		checkAccessChangeApproval.mockResolvedValue({
			ok: true,
			approvalId: 8,
			approvedBy: 'person-1',
			object: { id: OBJECT, type: 'task', status: 'todo' },
		})
		const graph = fakeGraph(() => json({ success: true }))
		const { client } = await connect(graph as unknown as typeof fetch)
		const res = await client.callTool({
			name: 'page_role_remove',
			arguments: { object_id: OBJECT, page_id: '1234567', user: '777000111' },
		})
		expect(payload(res)).toMatchObject({ removed: true })
		const del = calls(graph)[1]
		expect(del?.init?.method).toBe('DELETE')
		expect(del?.url.searchParams.get('user')).toBe('777000111')
	})

	it('does not mark the approval used when Meta refuses, and counts it as an error from Meta', async () => {
		checkAccessChangeApproval.mockResolvedValue({
			ok: true,
			approvalId: 9,
			approvedBy: 'person-1',
			object: { id: OBJECT, type: 'task', status: 'todo' },
		})
		const graph = fakeGraph(() => json({ error: { code: 200, message: 'Permissions error' } }, 403))
		const { client, trackToolCalled } = await connect(graph as unknown as typeof fetch)
		const res = await client.callTool({ name: 'page_role_assign', arguments: ASSIGN })
		expect(res.isError).toBe(true)
		expect(payload(res).error).toMatchObject({
			code: '200',
			kind: 'permission',
			refused_by: 'meta',
		})
		expect(recordSendOutcome).not.toHaveBeenCalled()
		expect(trackToolCalled).toHaveBeenCalledWith(
			expect.objectContaining({ outcome: 'error_from_meta', errorCode: '200' }),
		)
	})

	it('invites a business person with email and role to the business given', async () => {
		checkAccessChangeApproval.mockResolvedValue({
			ok: true,
			approvalId: 10,
			approvedBy: 'person-1',
			object: { id: OBJECT, type: 'task', status: 'todo' },
		})
		const graph = fakeGraph(() => json({ id: '555' }))
		const { client } = await connect(graph as unknown as typeof fetch)
		const res = await client.callTool({
			name: 'business_person_invite',
			arguments: {
				object_id: OBJECT,
				business_id: '99999',
				email: 'a@example.dk',
				role: 'EMPLOYEE',
			},
		})
		expect(payload(res)).toEqual({ invited: true, invitation_id: '555' })
		const post = calls(graph)[0]
		expect(post?.url.pathname).toMatch(/\/99999\/business_users$/)
		expect(JSON.parse(String(post?.init?.body))).toEqual({
			email: 'a@example.dk',
			role: 'EMPLOYEE',
		})
	})

	it('lets only one of two parallel calls on one approval reach Meta', async () => {
		checkAccessChangeApproval.mockResolvedValue({
			ok: true,
			approvalId: 7,
			approvedBy: 'person-1',
			object: { id: OBJECT, type: 'task', status: 'todo' },
		})
		// A stand-in for the claim: the first caller gets it, the next one is refused.
		let taken = false
		claimAccessApproval.mockImplementation(async () => {
			if (taken) return false
			taken = true
			return true
		})
		const graph = fakeGraph(() => json({ success: true }))
		const { client } = await connect(graph as unknown as typeof fetch)
		const [a, b] = await Promise.all([
			client.callTool({ name: 'page_role_assign', arguments: ASSIGN }),
			client.callTool({ name: 'page_role_assign', arguments: ASSIGN }),
		])
		const codes = [a, b].map((r) => payload(r).error?.code ?? 'ok').sort()
		expect(codes).toEqual(['ACCESS_CHANGE_ALREADY_USED', 'ok'])
		// One Page token lookup and one role call, for one change.
		expect(calls(graph).filter((c) => c.init?.method === 'POST')).toHaveLength(1)
		expect(recordSendOutcome).toHaveBeenCalledOnce()
		expect(releaseAccessApproval).not.toHaveBeenCalled()
	})

	it('gives the approval back when Meta refuses the change', async () => {
		checkAccessChangeApproval.mockResolvedValue({
			ok: true,
			approvalId: 7,
			approvedBy: 'person-1',
			object: { id: OBJECT, type: 'task', status: 'todo' },
		})
		const graph = fakeGraph(() =>
			json({ error: { message: 'nope', type: 'OAuthException', code: 200 } }, 403),
		)
		const { client } = await connect(graph as unknown as typeof fetch)
		await client.callTool({ name: 'page_role_assign', arguments: ASSIGN })
		expect(claimAccessApproval).toHaveBeenCalledOnce()
		expect(releaseAccessApproval).toHaveBeenCalledOnce()
		expect(recordSendOutcome).not.toHaveBeenCalled()
	})

	it('binds the invite to the business named on the approval', async () => {
		// The approval names business 99999 as its asset; the draft says nothing about any other.
		checkAccessChangeApproval.mockImplementation(
			async (_db: unknown, p: { change: { asset?: string } }) =>
				p.change.asset === '99999'
					? {
							ok: true,
							approvalId: 7,
							approvedBy: 'person-1',
							object: { id: OBJECT, type: 'task', status: 'todo' },
						}
					: { ok: false, reason: 'CHANGE_MISMATCH', message: 'x' },
		)
		const graph = fakeGraph(() => json({ id: '555' }))
		const { client } = await connect(graph as unknown as typeof fetch)
		const base = { object_id: OBJECT, email: 'a@example.dk', role: 'EMPLOYEE' }

		const other = await client.callTool({
			name: 'business_person_invite',
			arguments: { ...base, business_id: '88888' },
		})
		expect(payload(other).error.code).toBe('ACCESS_CHANGE_CHANGE_MISMATCH')
		expect(graph).not.toHaveBeenCalled()
		expect(claimAccessApproval).not.toHaveBeenCalled()

		// Leaving the business out is no longer a way round it: it is required.
		const none = await client.callTool({ name: 'business_person_invite', arguments: base })
		expect(none.isError).toBe(true)
		expect(graph).not.toHaveBeenCalled()

		const right = await client.callTool({
			name: 'business_person_invite',
			arguments: { ...base, business_id: '99999' },
		})
		expect(payload(right)).toEqual({ invited: true, invitation_id: '555' })
		expect(calls(graph)[0]?.url.pathname).toMatch(/\/99999\/business_users$/)
	})

	it('reads Page info and lists people on the admin token, as plain lists', async () => {
		const graph = vi.fn(async (url: URL | string | Request) => {
			const u = new URL(String(url))
			if (u.pathname.endsWith('/business_users')) {
				return json({
					data: [{ id: '1', name: 'Anna', role: 'ADMIN' }],
					paging: { cursors: { after: 'A' }, next: 'https://x' },
				})
			}
			return json({ name: 'Our Page', about: 'Hello' })
		})
		const { client } = await connect(graph as unknown as typeof fetch, 'read')
		const info = await client.callTool({
			name: 'page_info_read',
			arguments: { page_id: '1234567' },
		})
		expect(payload(info)).toEqual({ name: 'Our Page', about: 'Hello' })
		const people = await client.callTool({
			name: 'business_people_list',
			arguments: { business_id: '99999' },
		})
		expect(payload(people)).toEqual({
			items: [{ id: '1', name: 'Anna', role: 'ADMIN' }],
			has_more: true,
			next_after: 'A',
		})
		for (const [, init] of graph.mock.calls as unknown as [unknown, RequestInit][]) {
			expect(init.headers).toMatchObject({ Authorization: `Bearer ${ADMIN}` })
		}
	})

	it('asks for the business id when it cannot be found, and refuses an empty Page edit', async () => {
		const graph = vi.fn(async () => json({}))
		const { client } = await connect(graph as unknown as typeof fetch, 'read_write')
		const people = await client.callTool({ name: 'system_users_list', arguments: {} })
		expect(payload(people).error.code).toBe('BUSINESS_UNKNOWN')
		const edit = await client.callTool({
			name: 'page_info_edit',
			arguments: { page_id: '1234567' },
		})
		expect(payload(edit).error.code).toBe('NOTHING_TO_CHANGE')
	})

	it('keeps a Read agent from the writes', async () => {
		const graph = fakeGraph(() => json({ success: true }))
		const { client } = await connect(graph as unknown as typeof fetch, 'read')
		const res = await client.callTool({ name: 'page_role_assign', arguments: ASSIGN })
		expect(res.isError).toBe(true)
		expect(graph).not.toHaveBeenCalled()
		expect(checkAccessChangeApproval).not.toHaveBeenCalled()
	})
})
