import type { Database } from '@maskin/db'
import { linkedinToolCalls } from '@maskin/db/schema'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { credentialMock } = vi.hoisted(() => ({ credentialMock: vi.fn() }))
vi.mock('../../../../../lib/integrations/lookup', () => ({
	actorScopedProviders: new Set(['linkedin-unipile']),
	findIntegrationRow: credentialMock,
	getCredential: vi.fn(async () => ({ value: JSON.stringify({ account_id: 'acc_1' }) })),
}))
vi.mock('../../../../../lib/workspace-auth', () => ({ isWorkspaceMember: async () => true }))
vi.mock('../../../../../lib/crypto', () => ({
	decrypt: () => JSON.stringify({ account_id: 'acc_1' }),
	encrypt: (v: string) => v,
}))

import { LinkedInIntegrationError } from '../../../../../lib/integrations/providers/linkedin-unipile/errors'
import {
	__setLinkedInClientForTests,
	replyToLinkedInThread,
	sendLinkedInMessage,
} from '../../../../../lib/integrations/providers/linkedin-unipile/operations'
import type { LinkedInClient } from '../../../../../lib/integrations/providers/linkedin-unipile/unipile-client'

/** Just enough database for one call: the integration row, and an empty idempotency ledger. */
const db = {
	select: () => ({
		from: (table: unknown) => ({
			where: () => ({
				limit: async () => (table === linkedinToolCalls ? [] : [{ id: 'int-1', status: 'active' }]),
			}),
		}),
	}),
	insert: () => ({ values: async () => undefined }),
	update: () => ({ set: () => ({ where: async () => undefined }) }),
	delete: () => ({ where: async () => undefined }),
} as unknown as Database

const ctx = { db, actorId: 'actor-1', workspaceId: 'ws-1' }
const sent = { status: 200, body: { object: 'MessageSent', message_id: 'm-1' }, headers: {} }

/** The profile is Marinus Tjellesen. `messages` is what the thread holds. */
function stub(messages: Array<{ id: string; sender_id: string; is_sender: boolean }> = []) {
	const calls: string[] = []
	__setLinkedInClientForTests(
		() =>
			({
				getProfile: async () => {
					calls.push('getProfile')
					return {
						status: 200,
						body: { id: 'ACoAAA-m', display_name: 'Marinus Tjellesen' },
						headers: {},
					}
				},
				listMessages: async () => {
					calls.push('listMessages')
					return { status: 200, body: { data: messages }, headers: {} }
				},
				sendMessage: async () => {
					calls.push('sendMessage')
					return sent
				},
				reply: async () => {
					calls.push('reply')
					return sent
				},
			}) as unknown as LinkedInClient,
	)
	return calls
}

beforeEach(() => {
	credentialMock.mockResolvedValue({ id: 'int-1', actorId: 'actor-1', credentials: 'encrypted' })
})

afterEach(() => {
	__setLinkedInClientForTests(null)
	vi.restoreAllMocks()
})

const message = (body: string) => ({
	recipient_urn: 'ACoAAA-m',
	body,
	idempotency_key: 'k-1',
})

describe('sendLinkedInMessage: greeting name', () => {
	it('refuses a message that greets someone else and sends nothing', async () => {
		const calls = stub()
		const err = await sendLinkedInMessage(ctx, message('Hej Thomas, tak for sidst.')).catch(
			(e) => e,
		)
		expect(err).toBeInstanceOf(LinkedInIntegrationError)
		expect(err.code).toBe('INVALID_INPUT')
		expect(err.message).toContain('Thomas')
		expect(err.message).toContain('Marinus Tjellesen')
		expect(calls).toEqual(['getProfile'])
	})

	it('sends when the greeting is the profile first name', async () => {
		const calls = stub()
		await sendLinkedInMessage(ctx, message('Hej Marinus, tak for sidst.'))
		expect(calls).toEqual(['getProfile', 'sendMessage'])
	})

	it('does not look up the profile for a message with no name in it', async () => {
		const calls = stub()
		await sendLinkedInMessage(ctx, message('Hi there, tak for sidst.'))
		expect(calls).toEqual(['sendMessage'])
	})
})

describe('replyToLinkedInThread: greeting name', () => {
	const reply = (body: string) => ({
		thread_id: 'thread-1',
		body,
		in_reply_to_message_id: 'in-1',
	})
	const fromThem = { id: 'in-1', sender_id: 'ACoAAA-m', is_sender: false }
	const fromMe = { id: 'out-1', sender_id: 'me', is_sender: true }

	it('refuses a reply that greets someone else and sends nothing', async () => {
		const calls = stub([fromThem, fromMe])
		const err = await replyToLinkedInThread(ctx, reply('Hej Thomas, tak for svaret.')).catch(
			(e) => e,
		)
		expect(err).toBeInstanceOf(LinkedInIntegrationError)
		expect(err.code).toBe('INVALID_INPUT')
		expect(calls).toEqual(['listMessages', 'getProfile'])
	})

	it('sends when the greeting is the other person', async () => {
		const calls = stub([fromThem, fromMe])
		await replyToLinkedInThread(ctx, reply('Hej Marinus, tak for svaret.'))
		expect(calls).toEqual(['listMessages', 'getProfile', 'reply'])
	})

	it('makes no lookup for a reply with no name in it', async () => {
		const calls = stub([fromThem])
		await replyToLinkedInThread(ctx, reply('Tak for svaret.'))
		expect(calls).toEqual(['reply'])
	})

	it('does not check a thread with no single other person', async () => {
		const calls = stub([
			fromThem,
			{ id: 'in-2', sender_id: 'ACoAAA-other', is_sender: false },
			fromMe,
		])
		await replyToLinkedInThread(ctx, reply('Hej Thomas, tak for svaret.'))
		expect(calls).toEqual(['listMessages', 'reply'])
	})
})
