import type { CommentDecision } from '@maskin/shared'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const recordSendOutcome = vi.fn()
vi.mock('../../lib/send-closure', () => ({
	recordSendOutcome: (...a: unknown[]) => recordSendOutcome(...a),
}))

import {
	type DraftEmail,
	addressesOf,
	alreadySentMessage,
	bodyMatches,
	isSentCopyOf,
	normalizeSubject,
	settleDraftsAlreadySent,
} from '../../lib/sent-folder-check'

const BODY =
	'Hej, vi vil gerne høre om jeres priser for Cura Økosystem og hvordan integrationen fungerer i praksis. Mvh Sebastian'

const draft = (over: Partial<DraftEmail> = {}): DraftEmail => ({
	to: ['curaokosystem@systematic.com'],
	subject: 'Spørgsmål om integration',
	body: BODY,
	createdAt: new Date('2026-12-10T08:00:00Z'),
	...over,
})

const message = (over: Record<string, unknown> = {}) =>
	({
		message_id: 'm1',
		from: 'Sebastian <s@example.com>',
		to: 'CuraOkosystem@systematic.com',
		cc: '',
		subject: 'Spørgsmål om integration',
		date: '2026-12-13T09:00:00Z',
		labels: ['Sent'],
		body: BODY,
		body_truncated: false,
		attachments: [],
		...over,
	}) as never

describe('sent folder matching', () => {
	it('reads addresses from names and lists, lower case', () => {
		expect(addressesOf('Mette <Mette@Northwind.dk>, b@x.io; "C" <c@x.io>')).toEqual([
			'mette@northwind.dk',
			'b@x.io',
			'c@x.io',
		])
	})

	it('ignores reply prefixes and spacing in a subject', () => {
		expect(normalizeSubject('  RE: Fwd:  Hello   there ')).toBe('hello there')
	})

	it('accepts a lightly edited copy and refuses a different or too short text', () => {
		expect(bodyMatches(BODY, `${BODY} Tak på forhånd`)).toBe(true)
		expect(bodyMatches(BODY, BODY.replace('priser', 'tilbud'))).toBe(true)
		expect(bodyMatches(BODY, 'Hej, her er en helt anden mail om noget andet.')).toBe(false)
		expect(bodyMatches('Tak', 'Tak')).toBe(false)
	})

	it('matches the same email sent by hand after the draft was written', () => {
		expect(isSentCopyOf(draft(), message())).toBe(true)
	})

	it.each([
		['not in Sent', { labels: ['Inbox'] }],
		['sent before the draft was written', { date: '2026-12-09T09:00:00Z' }],
		['another recipient', { to: 'someone@else.com' }],
		['another subject', { subject: 'Noget andet' }],
		['another text', { body: 'Et helt andet indhold uden overlap med kladden overhovedet.' }],
	])('does not match when it is %s', (_name, over) => {
		expect(isSentCopyOf(draft(), message(over))).toBe(false)
	})

	it('needs every recipient of the draft, and counts Cc', () => {
		const two = draft({ to: ['curaokosystem@systematic.com', 'b@x.io'] })
		expect(isSentCopyOf(two, message())).toBe(false)
		expect(isSentCopyOf(two, message({ cc: 'B@x.io' }))).toBe(true)
	})
})

describe('settleDraftsAlreadySent', () => {
	const emailRow = (id: string, over: Record<string, unknown> = {}) => ({
		id,
		type: 'task',
		status: 'todo',
		title: `Email ${id}`,
		content: BODY,
		metadata: { kind: 'email', to: 'curaokosystem@systematic.com', subject: 'Spørgsmål' },
		createdAt: new Date('2026-12-10T08:00:00Z'),
		...over,
	})
	const dbWith = (rows: unknown[]) =>
		({ select: () => ({ from: () => ({ where: async () => rows }) }) }) as never
	const decision = (ids: string[]): CommentDecision =>
		({
			title: 'Send?',
			summary: 's',
			options: [
				{ label: 'Send', consequences: ['a', 'b'], recommended: true, destructive: true },
				{ label: 'Skip', consequences: ['a', 'b'] },
			],
			drafts: ids.map((id) => ({ id, object_id: id })),
		}) as never
	const found = { threadId: 't1', sentAt: '2026-12-13T09:00:00Z', account: 'a@x.io' }

	beforeEach(() => {
		recordSendOutcome.mockReset()
		recordSendOutcome.mockResolvedValue({ delivered: true, task_closed: true })
	})

	it('marks an already sent draft as sent and returns it', async () => {
		const lookup = vi.fn(async () => found)
		const out = await settleDraftsAlreadySent(
			dbWith([emailRow('d1')]),
			{ workspaceId: 'w', actorId: 'a', decision: decision(['d1']) },
			lookup,
		)
		expect(out).toHaveLength(1)
		expect(out[0]?.objectId).toBe('d1')
		expect(recordSendOutcome).toHaveBeenCalledTimes(1)
		expect(recordSendOutcome.mock.calls[0]?.[1]).toMatchObject({
			provider: 'gmail',
			target: { id: 'd1', type: 'task' },
			data: { already_sent: true, thread_id: 't1' },
		})
	})

	it('settles only the drafts that were sent and leaves the rest for the card', async () => {
		const lookup = vi.fn(async (_db: unknown, q: { draft: DraftEmail }) =>
			q.draft.subject === 'Sent one' ? found : null,
		)
		const rows = [
			emailRow('d1', { metadata: { kind: 'email', to: 'a@x.io', subject: 'Sent one' } }),
			emailRow('d2', { metadata: { kind: 'email', to: 'b@x.io', subject: 'Not sent' } }),
		]
		const out = await settleDraftsAlreadySent(
			dbWith(rows),
			{ workspaceId: 'w', actorId: 'a', decision: decision(['d1', 'd2']) },
			lookup as never,
		)
		expect(out.map((s) => s.objectId)).toEqual(['d1'])
		expect(recordSendOutcome).toHaveBeenCalledTimes(1)
	})

	it('skips drafts that are not email objects or are already closed', async () => {
		const lookup = vi.fn(async () => found)
		const rows = [
			emailRow('d1', { metadata: { kind: 'linkedin_message', to: 'x' } }),
			emailRow('d2', { status: 'done' }),
		]
		const out = await settleDraftsAlreadySent(
			dbWith(rows),
			{ workspaceId: 'w', actorId: 'a', decision: decision(['d1', 'd2']) },
			lookup,
		)
		expect(out).toEqual([])
		expect(lookup).not.toHaveBeenCalled()
	})

	it('does not refuse the card when the record of the send failed', async () => {
		recordSendOutcome.mockResolvedValue({ delivered: false, task_closed: false })
		const out = await settleDraftsAlreadySent(
			dbWith([emailRow('d1')]),
			{ workspaceId: 'w', actorId: 'a', decision: decision(['d1']) },
			async () => found,
		)
		expect(out).toEqual([])
	})

	it('posts the card as before when the lookup throws', async () => {
		const out = await settleDraftsAlreadySent(
			dbWith([emailRow('d1')]),
			{ workspaceId: 'w', actorId: 'a', decision: decision(['d1']) },
			async () => {
				throw new Error('gmail down')
			},
		)
		expect(out).toEqual([])
		expect(recordSendOutcome).not.toHaveBeenCalled()
	})

	it('does not mark a draft sent when its lookup ends after the timeout', async () => {
		vi.useFakeTimers()
		try {
			let finish: (m: typeof found) => void = () => {}
			const slow = new Promise<typeof found>((resolve) => {
				finish = resolve
			})
			const pending = settleDraftsAlreadySent(
				dbWith([emailRow('d1')]),
				{ workspaceId: 'w', actorId: 'a', decision: decision(['d1']) },
				() => slow,
			)
			await vi.advanceTimersByTimeAsync(10_001)
			expect(await pending).toEqual([])
			// The lookup finishes after the card was let through: it must not record a send now.
			finish(found)
			await vi.advanceTimersByTimeAsync(10)
			expect(recordSendOutcome).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	it('still returns the drafts marked sent before the timeout', async () => {
		vi.useFakeTimers()
		try {
			const rows = [
				emailRow('d1', { metadata: { kind: 'email', to: 'a@x.io', subject: 'Sent one' } }),
				emailRow('d2', { metadata: { kind: 'email', to: 'b@x.io', subject: 'Slow one' } }),
			]
			const lookup = vi.fn((_db: unknown, q: { draft: DraftEmail }) =>
				q.draft.subject === 'Sent one' ? Promise.resolve(found) : new Promise<never>(() => {}),
			)
			const pending = settleDraftsAlreadySent(
				dbWith(rows),
				{ workspaceId: 'w', actorId: 'a', decision: decision(['d1', 'd2']) },
				lookup as never,
			)
			await vi.advanceTimersByTimeAsync(10_001)
			expect((await pending).map((s) => s.objectId)).toEqual(['d1'])
			expect(recordSendOutcome).toHaveBeenCalledTimes(1)
		} finally {
			vi.useRealTimers()
		}
	})

	it('makes no query for a card with no saved draft', async () => {
		const db = { select: vi.fn() } as never
		const noObject = { ...decision([]), drafts: undefined, draft: { body: 'text' } } as never
		expect(
			await settleDraftsAlreadySent(db, { workspaceId: 'w', actorId: 'a', decision: noObject }),
		).toEqual([])
		expect((db as unknown as { select: ReturnType<typeof vi.fn> }).select).not.toHaveBeenCalled()
	})

	it('tells the agent what to do next', () => {
		const msg = alreadySentMessage([{ objectId: 'd1', title: 'Email d1', match: found }])
		expect(msg).toMatch(/marked sent/)
		expect(msg).toMatch(/Post the card again/)
	})
})
