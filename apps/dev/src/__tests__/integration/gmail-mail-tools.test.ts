import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events, integrations, workspaceMembers } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encrypt } from '../../lib/crypto'
import { insertActor, insertAgentGrant, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

const { default: gmailRoutes } = await import('../../routes/integrations-gmail')

/**
 * Search, read and archive or label through the normal Gmail API. Gmail is stubbed at `fetch`
 * (by URL, because the routes call it in parallel): this proves our rules (who may read, who may
 * change labels, which account is used, what is refused), not that Gmail behaves as assumed.
 */

const fetchMock = vi.fn()

beforeEach(() => {
	vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
	fetchMock.mockReset()
	vi.unstubAllGlobals()
})

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' },
	})

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64url')

const LABELS = {
	labels: [
		{ id: 'INBOX', name: 'INBOX', type: 'system' },
		{ id: 'UNREAD', name: 'UNREAD', type: 'system' },
		{ id: 'TRASH', name: 'TRASH', type: 'system' },
		{ id: 'Label_7', name: 'Receipts', type: 'user' },
	],
}

const THREAD_FULL = {
	id: 'thr1',
	messages: [
		{
			id: 'msg1',
			labelIds: ['INBOX', 'UNREAD', 'Label_7'],
			internalDate: '1764000000000',
			payload: {
				mimeType: 'multipart/mixed',
				headers: [
					{ name: 'From', value: 'Mette Holm <mette@northwind.dk>' },
					{ name: 'To', value: 'sender@example.com' },
					{ name: 'Subject', value: 'Invoice 4711' },
				],
				parts: [
					{
						mimeType: 'multipart/alternative',
						parts: [
							{
								partId: '0.0',
								mimeType: 'text/plain',
								body: { data: b64('Hello, see attached.') },
							},
							{ partId: '0.1', mimeType: 'text/html', body: { data: b64('<p>Hello HTML</p>') } },
						],
					},
					{
						partId: '1',
						mimeType: 'application/pdf',
						filename: 'invoice 4711.pdf',
						body: { attachmentId: 'ATT-1', size: 1234 },
					},
				],
			},
		},
	],
}

const THREAD_META = {
	id: 'thr1',
	messages: [
		{
			id: 'msg1',
			labelIds: ['INBOX', 'UNREAD'],
			snippet: 'Hello, see attached.',
			internalDate: '1764000000000',
			payload: {
				headers: [
					{ name: 'From', value: 'Mette Holm <mette@northwind.dk>' },
					{ name: 'Subject', value: 'Invoice 4711' },
				],
			},
		},
	],
}

/** Answers Gmail by path and records every call as "METHOD path" with its token. */
function stubGmail(options: { emptySearch?: boolean } = {}) {
	const calls: Array<{ method: string; url: string; token: string; body?: unknown }> = []
	fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
		const url = String(input)
		const method = init?.method ?? 'GET'
		const headers = (init?.headers ?? {}) as Record<string, string>
		calls.push({
			method,
			url,
			token: headers.Authorization ?? '',
			body: init?.body ? JSON.parse(String(init.body)) : undefined,
		})
		const path = url.replace('https://gmail.googleapis.com/gmail/v1/users/me', '')
		if (path.startsWith('/labels')) return json(200, LABELS)
		if (path.startsWith('/threads/thr1/modify')) {
			return json(200, { id: 'thr1', messages: [{ labelIds: ['UNREAD', 'Label_7'] }] })
		}
		if (path.startsWith('/threads/thr1?format=full')) return json(200, THREAD_FULL)
		if (path.startsWith('/threads/thr1?')) return json(200, THREAD_META)
		if (path.startsWith('/threads?')) {
			// Gmail answers a search with no matches with 204 No Content and no body.
			if (options.emptySearch) return new Response(null, { status: 204 })
			return json(200, { threads: [{ id: 'thr1' }] })
		}
		return json(404, { error: { message: 'Not Found' } })
	})
	return calls
}

function appFor(actorId: string) {
	const app = new OpenAPIHono<{ Variables: { db: Database; actorId: string } }>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		await next()
	})
	app.route('/api/integrations/gmail', gmailRoutes as never)
	return app
}

type Access = 'read' | 'read_write' | null

async function insertGmail(
	workspaceId: string,
	agentId: string,
	externalId: string,
	token: string,
	access: Access,
	createdAt?: Date,
) {
	const [row] = await db
		.insert(integrations)
		.values({
			workspaceId,
			provider: 'gmail',
			status: 'active',
			externalId,
			credentials: encrypt(
				JSON.stringify({ accessToken: token, expiresAt: Date.now() + 60 * 60 * 1000 }),
			),
			createdBy: getTestActorId(),
			defaultAgentAccess: 'none' as const,
			...(createdAt ? { createdAt } : {}),
		})
		.returning()
	if (!row) throw new Error('gmail integration was not inserted')
	if (access) {
		await insertAgentGrant(db, { workspaceId, integrationId: row.id, actorId: agentId, access })
	}
}

async function setup(accounts: Array<{ address: string; token: string; access: Access }>) {
	const workspace = await insertWorkspace(db, getTestActorId())
	const agent = await insertActor(db, { type: 'agent' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: workspace.id, actorId: agent.id, role: 'member' })
	let day = 1
	for (const a of accounts) {
		await insertGmail(
			workspace.id,
			agent.id,
			a.address,
			a.token,
			a.access,
			new Date(`2026-01-${String(day++).padStart(2, '0')}`),
		)
	}
	const headers = { 'Content-Type': 'application/json', 'X-Workspace-Id': workspace.id }
	const app = appFor(agent.id)
	return {
		workspaceId: workspace.id,
		archive: (body: Record<string, unknown>) =>
			app.request('/api/integrations/gmail/archive-threads', {
				method: 'POST',
				headers,
				body: JSON.stringify(body),
			}),
		search: (query = '') => app.request(`/api/integrations/gmail/search${query}`, { headers }),
		thread: (query: string) => app.request(`/api/integrations/gmail/thread${query}`, { headers }),
		labels: (body: Record<string, unknown>) =>
			app.request('/api/integrations/gmail/thread-labels', {
				method: 'POST',
				headers,
				body: JSON.stringify(body),
			}),
	}
}

const one = (access: Access) => [{ address: 'sender@example.com', token: 'tok-1', access }]

describe('GET /api/integrations/gmail/search', () => {
	it('lets a read agent search and lists subject, sender, labels and unread', async () => {
		const calls = stubGmail()
		const { search } = await setup(one('read'))

		const res = await search('?q=from%3Amette%20is%3Aunread&max_results=5')

		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			threads: Array<Record<string, unknown>>
			next_page_token: string | null
		}
		expect(body.threads).toEqual([
			{
				thread_id: 'thr1',
				subject: 'Invoice 4711',
				from: 'Mette Holm <mette@northwind.dk>',
				date: '2025-11-24T16:00:00.000Z',
				snippet: 'Hello, see attached.',
				message_count: 1,
				labels: ['Inbox', 'Unread'],
				unread: true,
			},
		])
		const list = calls.find((c) => c.url.includes('/threads?'))
		expect(list?.url).toContain('q=from%3Amette+is%3Aunread')
		expect(list?.url).toContain('maxResults=5')
		expect(calls.every((c) => c.method === 'GET')).toBe(true)
	})

	it('returns an empty thread list, not an error, when Gmail answers 204 for a search with no matches', async () => {
		const calls = stubGmail({ emptySearch: true })
		const { search } = await setup(one('read'))

		const res = await search('?q=no-such-thing')

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ threads: [], next_page_token: null })
		// The query still went out, so an empty result cannot be confused with a dropped search.
		const list = calls.find((c) => c.url.includes('/threads?'))
		expect(list?.url).toContain('q=no-such-thing')
	})

	it('passes a quoted name and an OR query to Gmail unchanged', async () => {
		const calls = stubGmail()
		const { search } = await setup(one('read'))

		for (const q of [
			'"Peter Holme Jensen"',
			'"Martin Gade" OR bluelogistics OR from:anna@example.com',
		]) {
			calls.length = 0
			const res = await search(`?q=${encodeURIComponent(q)}`)

			expect(res.status).toBe(200)
			const list = calls.find((c) => c.url.includes('/threads?'))
			// What Gmail receives decodes to exactly the text the agent sent, so a name or an OR
			// query is never dropped or widened into "newest threads".
			expect(new URL(list?.url ?? '').searchParams.get('q')).toBe(q)
		}
	})

	it('refuses an agent with no Gmail access and asks Gmail nothing', async () => {
		const calls = stubGmail()
		const { search } = await setup(one(null))

		const res = await search()

		expect(res.status).toBe(403)
		expect(calls).toHaveLength(0)
	})

	it('refuses a page token that could change the Gmail URL', async () => {
		const calls = stubGmail()
		const { search } = await setup(one('read'))

		const res = await search('?page_token=x%26labelIds%3DTRASH')

		expect(res.status).toBe(400)
		expect(calls).toHaveLength(0)
	})
})

describe('GET /api/integrations/gmail/thread', () => {
	it('returns every message with sender, body text, labels and attachments', async () => {
		const calls = stubGmail()
		const { thread } = await setup(one('read'))

		const res = await thread('?thread_id=thr1')

		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			subject: string
			labels: string[]
			messages: Array<Record<string, unknown>>
		}
		expect(body.subject).toBe('Invoice 4711')
		expect(body.labels).toEqual(['Inbox', 'Unread', 'Receipts'])
		expect(body.messages[0]).toMatchObject({
			message_id: 'msg1',
			from: 'Mette Holm <mette@northwind.dk>',
			to: 'sender@example.com',
			// The plain part wins over the HTML part.
			body: 'Hello, see attached.',
			body_truncated: false,
			attachments: [
				{
					name: 'invoice 4711.pdf',
					mime_type: 'application/pdf',
					size_bytes: 1234,
					part_id: '1',
					attachment_id: 'ATT-1',
				},
			],
		})
		expect(calls.every((c) => c.method === 'GET')).toBe(true)
	})

	it('answers 404 for a thread Gmail does not have', async () => {
		stubGmail()
		const { thread } = await setup(one('read'))

		const res = await thread('?thread_id=nope')

		expect(res.status).toBe(404)
	})

	it('refuses a thread id that could change the Gmail URL', async () => {
		const calls = stubGmail()
		const { thread } = await setup(one('read'))

		const res = await thread('?thread_id=thr1%2Fmodify')

		expect(res.status).toBe(400)
		expect(calls).toHaveLength(0)
	})
})

describe('POST /api/integrations/gmail/thread-labels', () => {
	it('archives a thread for a read and write agent by removing it from the inbox', async () => {
		const calls = stubGmail()
		const { labels } = await setup(one('read_write'))

		const res = await labels({ thread_id: 'thr1', archive: true })

		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({
			thread_id: 'thr1',
			archived: true,
			removed: ['Inbox'],
		})
		const modify = calls.find((c) => c.url.includes('/modify'))
		expect(modify?.method).toBe('POST')
		expect(modify?.body).toEqual({ addLabelIds: [], removeLabelIds: ['INBOX'] })
	})

	it('adds a label by name, matched without regard to case, and marks read', async () => {
		const calls = stubGmail()
		const { labels } = await setup(one('read_write'))

		const res = await labels({
			thread_id: 'thr1',
			add_labels: ['receipts'],
			remove_labels: ['UNREAD'],
		})

		expect(res.status).toBe(200)
		const modify = calls.find((c) => c.url.includes('/modify'))
		expect(modify?.body).toEqual({ addLabelIds: ['Label_7'], removeLabelIds: ['UNREAD'] })
	})

	it('refuses a read-only agent and changes nothing', async () => {
		const calls = stubGmail()
		const { labels } = await setup(one('read'))

		const res = await labels({ thread_id: 'thr1', archive: true })

		expect(res.status).toBe(403)
		expect(calls).toHaveLength(0)
	})

	it('refuses a label that does not exist instead of creating it', async () => {
		const calls = stubGmail()
		const { labels } = await setup(one('read_write'))

		const res = await labels({ thread_id: 'thr1', add_labels: ['Nope'] })

		expect(res.status).toBe(400)
		expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
			'Receipts',
		)
		expect(calls.some((c) => c.method === 'POST')).toBe(false)
	})

	it('refuses to trash a thread through labels', async () => {
		const calls = stubGmail()
		const { labels } = await setup(one('read_write'))

		const res = await labels({ thread_id: 'thr1', add_labels: ['TRASH'] })

		expect(res.status).toBe(400)
		expect(calls.some((c) => c.method === 'POST')).toBe(false)
	})

	it('refuses a call that changes nothing', async () => {
		const calls = stubGmail()
		const { labels } = await setup(one('read_write'))

		const res = await labels({ thread_id: 'thr1' })

		expect(res.status).toBe(400)
		expect(calls).toHaveLength(0)
	})
})

/**
 * A Gmail inbox of `total` threads (t1..tN, newest first). A list answers the first `maxResults`
 * threads still in the inbox, a modify takes one out, and the INBOX label reports what is left,
 * so two calls over a 600 thread match behave as they would against Gmail.
 */
function stubInbox(total: number, options: { refuseModify?: string[] } = {}) {
	const inbox = new Set(Array.from({ length: total }, (_, i) => `t${i + 1}`))
	const calls: Array<{ method: string; url: string; body?: unknown }> = []
	fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
		const url = String(input)
		const method = init?.method ?? 'GET'
		calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
		const path = url.replace('https://gmail.googleapis.com/gmail/v1/users/me', '')
		if (path.startsWith('/threads?')) {
			const params = new URL(url).searchParams
			const max = Number(params.get('maxResults'))
			const ids = [...inbox]
			return json(200, {
				threads: ids.slice(0, max).map((id) => ({ id })),
				...(ids.length > max ? { nextPageToken: 'next' } : {}),
			})
		}
		const modify = path.match(/^\/threads\/([^/?]+)\/modify/)
		if (modify) {
			const id = modify[1] as string
			if (options.refuseModify?.includes(id)) {
				return json(400, { error: { message: 'Precondition check failed.' } })
			}
			inbox.delete(id)
			return json(200, { id })
		}
		if (path.startsWith('/labels/INBOX')) return json(200, { threadsTotal: inbox.size })
		return json(404, { error: { message: 'Not Found' } })
	})
	return { calls, inbox }
}

describe('POST /api/integrations/gmail/archive-threads', () => {
	it('archives 600 matching threads across two calls and returns the ids and what is left', async () => {
		const { calls, inbox } = stubInbox(600)
		const { archive, workspaceId } = await setup(one('read_write'))

		const first = await archive({ q: 'older_than:30d' })

		expect(first.status).toBe(200)
		const firstBody = (await first.json()) as {
			archived_count: number
			thread_ids: string[]
			failed: unknown[]
			more_matching: boolean
			inbox_threads_remaining: number
		}
		expect(firstBody.archived_count).toBe(500)
		expect(firstBody.thread_ids).toHaveLength(500)
		expect(firstBody.thread_ids).toContain('t1')
		expect(firstBody.failed).toEqual([])
		expect(firstBody.more_matching).toBe(true)
		expect(firstBody.inbox_threads_remaining).toBe(100)
		expect(inbox.size).toBe(100)

		const second = await archive({ q: 'older_than:30d' })

		const secondBody = (await second.json()) as typeof firstBody
		expect(secondBody.archived_count).toBe(100)
		expect(secondBody.more_matching).toBe(false)
		expect(secondBody.inbox_threads_remaining).toBe(0)
		expect(inbox.size).toBe(0)

		// Archive only: every change takes INBOX off and adds nothing, and the list is limited to
		// the inbox on top of the search.
		const modifies = calls.filter((c) => c.method === 'POST')
		expect(modifies).toHaveLength(600)
		expect(modifies.every((c) => JSON.stringify(c.body) === '{"removeLabelIds":["INBOX"]}')).toBe(
			true,
		)
		const list = calls.find((c) => c.url.includes('/threads?'))
		expect(new URL(list?.url ?? '').searchParams.get('labelIds')).toBe('INBOX')
		expect(new URL(list?.url ?? '').searchParams.get('q')).toBe('older_than:30d')

		// One audit row per call, holding the ids, so a change can be read back and undone.
		const rows = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, workspaceId), eq(events.entityType, 'integration')))
		const audits = rows.filter(
			(r) => (r.data as { gmail_action?: string }).gmail_action === 'archived_threads',
		)
		expect(audits).toHaveLength(2)
		const ids = audits.flatMap((r) => (r.data as { thread_ids: string[] }).thread_ids)
		expect(new Set(ids).size).toBe(600)
	})

	it('refuses a read-only agent and asks Gmail nothing', async () => {
		const { calls } = stubInbox(3)
		const { archive } = await setup(one('read'))

		const res = await archive({ q: 'older_than:30d' })

		expect(res.status).toBe(403)
		expect(calls).toHaveLength(0)
	})

	it('refuses an agent with no Gmail access', async () => {
		const { calls } = stubInbox(3)
		const { archive } = await setup(one(null))

		const res = await archive({ q: 'older_than:30d' })

		expect(res.status).toBe(403)
		expect(calls).toHaveLength(0)
	})

	it.each(['in:trash', 'older_than:1d in:spam', 'label:sent', 'in:drafts from:anna'])(
		'refuses the search "%s", which points at mail that archiving must not touch',
		async (q) => {
			const { calls, inbox } = stubInbox(3)
			const { archive } = await setup(one('read_write'))

			const res = await archive({ q })

			expect(res.status).toBe(400)
			expect(calls).toHaveLength(0)
			expect(inbox.size).toBe(3)
		},
	)

	it('does not refuse a search that only leaves sent mail out', async () => {
		stubInbox(2)
		const { archive } = await setup(one('read_write'))

		const res = await archive({ q: 'older_than:30d -in:sent' })

		expect(res.status).toBe(200)
	})

	it('refuses an empty search so the whole inbox is never archived by leaving it out', async () => {
		const { calls } = stubInbox(3)
		const { archive } = await setup(one('read_write'))

		const res = await archive({ q: '   ' })

		expect(res.status).toBe(400)
		expect(calls).toHaveLength(0)
	})

	it('respects max_threads and says more match', async () => {
		const { inbox } = stubInbox(10)
		const { archive } = await setup(one('read_write'))

		const res = await archive({ q: 'older_than:1d', max_threads: 4 })

		const body = (await res.json()) as { archived_count: number; more_matching: boolean }
		expect(body.archived_count).toBe(4)
		expect(body.more_matching).toBe(true)
		expect(inbox.size).toBe(6)
	})

	it('reports a thread Gmail refused and keeps the rest archived', async () => {
		const { inbox } = stubInbox(3, { refuseModify: ['t2'] })
		const { archive } = await setup(one('read_write'))

		const res = await archive({ q: 'older_than:1d' })

		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			thread_ids: string[]
			failed: Array<{ thread_id: string }>
			more_matching: boolean
		}
		expect(body.thread_ids.sort()).toEqual(['t1', 't3'])
		expect(body.failed.map((f) => f.thread_id)).toEqual(['t2'])
		expect(body.more_matching).toBe(true)
		expect([...inbox]).toEqual(['t2'])
	})
})

describe('with several Gmail accounts', () => {
	const two = (second: Access) => [
		{ address: 'sender@example.com', token: 'tok-first', access: 'read' as const },
		{ address: 'Other@example.com', token: 'tok-second', access: second },
	]

	it('reads the account named in the request, matched without regard to case', async () => {
		const calls = stubGmail()
		const { search } = await setup(two('read'))

		const res = await search('?account=other%40EXAMPLE.com')

		expect(res.status).toBe(200)
		expect(new Set(calls.map((c) => c.token))).toEqual(new Set(['Bearer tok-second']))
	})

	it('uses the first connected account when none is named', async () => {
		const calls = stubGmail()
		const { thread } = await setup(two('read'))

		const res = await thread('?thread_id=thr1')

		expect(res.status).toBe(200)
		expect(new Set(calls.map((c) => c.token))).toEqual(new Set(['Bearer tok-first']))
	})

	it('needs read and write on the named account to archive, whatever the other account allows', async () => {
		const calls = stubGmail()
		const { labels } = await setup(two('read'))

		const res = await labels({ thread_id: 'thr1', archive: true, account: 'other@example.com' })

		expect(res.status).toBe(404)
		expect(calls).toHaveLength(0)
	})
})
