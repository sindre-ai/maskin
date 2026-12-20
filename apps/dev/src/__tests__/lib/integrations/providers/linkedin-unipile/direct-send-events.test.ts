import type { Database } from '@maskin/db'
import { linkedinToolCalls } from '@maskin/db/schema'
import type { LinkedInMcpInstanceConfig } from '@maskin/mcp/linkedin'
import { toolName } from '@maskin/mcp/linkedin'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { capturePosthogEventMock } = vi.hoisted(() => ({ capturePosthogEventMock: vi.fn() }))
vi.mock('../../../../../lib/analytics/posthog', () => ({
	capturePosthogEvent: capturePosthogEventMock,
}))
vi.mock('../../../../../lib/integrations/lookup', () => ({
	actorScopedProviders: new Set(['linkedin-unipile']),
	findIntegrationRow: vi.fn(),
	getCredential: vi.fn(async () => ({ value: JSON.stringify({ account_id: 'acc_1' }) })),
}))
vi.mock('../../../../../lib/workspace-auth', () => ({ isWorkspaceMember: async () => true }))
vi.mock('../../../../../lib/crypto', () => ({
	decrypt: () => JSON.stringify({ account_id: 'acc_1' }),
	encrypt: (v: string) => v,
}))
// The agent sends itself, with no person's yes on the text: what these tests are about.
vi.mock('../../../../../lib/send-gate', () => ({
	decideSend: async () => 'send_now',
	pilotIsReason: async () => false,
	deniedMessage: () => 'Denied by the send setting.',
	withPilotReason: (message: string) => message,
}))
// No mandate (DNC, floor) rows in the fake database: every rule passes.
vi.mock('../../../../../lib/mandates/release-rules', () => ({
	refusalFromRules: async () => ({}),
	checkReleaseAtDraft: async () => ({ released: true }),
}))
// The action log needs a real database (a transaction and inserts). It is tested against
// Postgres elsewhere; here the call goes straight through so the tool handler is what runs.
vi.mock('../../../../../lib/integrations/providers/linkedin-unipile/action-log', async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	withActionLog: async (
		_ctx: unknown,
		_spec: unknown,
		run: (recorder: { set: () => void; markNoop: () => void }) => Promise<unknown>,
	) => run({ set: () => {}, markNoop: () => {} }),
}))

import { LinkedInIntegrationError } from '../../../../../lib/integrations/providers/linkedin-unipile/errors'
import { createLinkedInMcpServer } from '../../../../../lib/integrations/providers/linkedin-unipile/mcp-server'
import { __setLinkedInClientForTests } from '../../../../../lib/integrations/providers/linkedin-unipile/operations'
import type { LinkedInClient } from '../../../../../lib/integrations/providers/linkedin-unipile/unipile-client'

/**
 * `send_executed` for a LinkedIn send that never had a draft on an object: an agent on
 * Always allow calling a tool with text of its own. Those calls never reach
 * `recordSendOutcome`, so the event is fired at the tool boundary instead. These tests drive
 * the fan-out tool's own handler, so a branch that sends but forgets the event flips red here.
 *
 * The properties are the point as much as the count: a send_kind, an approval flag that is
 * false by definition on this path, and never the text or the person.
 */

const personal: LinkedInMcpInstanceConfig = {
	workspaceId: 'ws-1',
	actorId: 'sebastian',
	integrationId: 'int-1',
	unipileAccountId: 'acc_1',
	unipileAccSlug: 'sebastianbille',
	identityType: 'personal',
	identityUrn: 'urn:li:person:seb',
	identitySlug: 'personal',
	displayName: 'Sebastian Bille',
	mailboxId: null,
	messagingEnabled: true,
}

/**
 * Just enough database for one call: the integration row `preamble` reads, plus the idempotency
 * ledger. `priorRow` makes the call a replay: the ledger row is already there, so the claim's
 * insert collides and the stored answer comes back without anything being sent again.
 */
function fakeDb(priorRow?: Record<string, unknown>): Database {
	return {
		select: () => ({
			from: (table: unknown) => ({
				where: () => ({
					limit: async () =>
						table === linkedinToolCalls
							? priorRow
								? [priorRow]
								: []
							: [{ id: 'int-1', status: 'active' }],
				}),
			}),
		}),
		insert: (table: unknown) => ({
			values: async () => {
				if (table === linkedinToolCalls && priorRow) {
					throw Object.assign(new Error('duplicate key'), { code: '23505' })
				}
			},
		}),
		update: () => ({ set: () => ({ where: async () => undefined }) }),
		// A failed call releases its claim so an honest retry is not blocked.
		delete: () => ({ where: async () => undefined }),
	} as unknown as Database
}

let db: Database

beforeEach(() => {
	db = fakeDb()
})

afterEach(() => {
	__setLinkedInClientForTests(null)
	capturePosthogEventMock.mockReset()
})

function clientStub(overrides: Partial<Record<string, unknown>> = {}) {
	const calls: Array<{ name: string; args: unknown }> = []
	__setLinkedInClientForTests(() => {
		const record =
			(name: string) =>
			async (
				args: unknown,
			): Promise<{ status: number; body: unknown; headers: Record<string, string> }> => {
				calls.push({ name, args })
				return { status: 200, body: overrides[name] ?? {}, headers: {} }
			}
		return {
			commentOnPost: record('commentOnPost'),
			sendMessage: record('sendMessage'),
			reply: record('reply'),
			sendConnectionRequest: record('sendConnectionRequest'),
		} as unknown as LinkedInClient
	})
	return calls
}

function toolHandler(database: Database, verb: 'comment_on_post' | 'send_message') {
	const server = createLinkedInMcpServer(
		{ db: database, actorId: 'actor-1', workspaceId: 'ws-1' },
		[personal],
	)
	const registered = (
		server as unknown as {
			_registeredTools: Record<
				string,
				{ handler: (args: unknown, extra: unknown) => Promise<unknown> }
			>
		}
	)._registeredTools
	const entry = registered[toolName(personal, verb)]
	expect(entry).toBeDefined()
	return entry as unknown as { handler: (args: unknown, extra: unknown) => Promise<unknown> }
}

function sendEvents() {
	return capturePosthogEventMock.mock.calls.filter((call) => call[0] === 'send_executed')
}

describe('send_executed for a direct LinkedIn comment', () => {
	it('fires once, with the kind and approved false, and carries no text or person', async () => {
		clientStub({ commentOnPost: { object: 'CommentCreated', comment_id: 'c-1' } })

		await toolHandler(db, 'comment_on_post').handler(
			{ post_id: 'urn:li:activity:7000000000000000000', text: 'Great post, Ada.' },
			{},
		)

		const sent = sendEvents()
		expect(sent).toHaveLength(1)
		expect(sent[0]?.[1]).toBe('actor-1')
		expect(sent[0]?.[2]).toEqual({
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			send_kind: 'linkedin',
			approved: false,
		})
		expect(JSON.stringify(sent[0]?.[2])).not.toContain('Great post')
	})

	it('fires nothing when LinkedIn refuses the comment', async () => {
		__setLinkedInClientForTests(() => {
			return {
				commentOnPost: async () => {
					throw new LinkedInIntegrationError('LINKEDIN_UNAVAILABLE', 'upstream said no')
				},
			} as unknown as LinkedInClient
		})

		const result = (await toolHandler(db, 'comment_on_post').handler(
			{ post_id: 'urn:li:activity:7000000000000000000', text: 'Great post, Ada.' },
			{},
		)) as { isError?: boolean }

		expect(result.isError).toBe(true)
		expect(sendEvents()).toHaveLength(0)
	})

	it('fires nothing when the same comment is replayed from the ledger', async () => {
		const calls = clientStub()
		const replaying = fakeDb({
			status: '200',
			createdAt: new Date(),
			response: { comment_id: 'c-1', post_id: 'urn:li:activity:7000000000000000000' },
		})

		const result = (await toolHandler(replaying, 'comment_on_post').handler(
			{ post_id: 'urn:li:activity:7000000000000000000', text: 'Great post, Ada.' },
			{},
		)) as { content: Array<{ text: string }> }

		expect(JSON.parse(result.content[0].text).replayed).toBe(true)
		expect(calls).toHaveLength(0)
		expect(sendEvents()).toHaveLength(0)
	})
})

describe('send_executed for a direct LinkedIn message', () => {
	it('fires once, and carries no message text', async () => {
		clientStub({ sendMessage: { object: 'MessageSent', message_id: 'm-1' } })

		await toolHandler(db, 'send_message').handler(
			{
				recipient_urn: 'ACoAAAxxxxxBxxxxxxxxxxxxxxxxxxxxxxxxxxx',
				body: 'Hello Ada, quick question.',
				idempotency_key: 'k-1',
			},
			{},
		)

		const sent = sendEvents()
		expect(sent).toHaveLength(1)
		expect(sent[0]?.[2]).toEqual({
			workspace_id: 'ws-1',
			actor_id: 'actor-1',
			send_kind: 'linkedin',
			approved: false,
		})
	})
})
