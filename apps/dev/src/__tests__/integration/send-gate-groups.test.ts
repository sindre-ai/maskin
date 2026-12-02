import { type GroupLevels, integrations, workspaceMembers } from '@maskin/db/schema'
import { describe, expect, it } from 'vitest'
import { decideSend } from '../../lib/send-gate'
import { insertActor, insertAgentGrant, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * The send gate reads the level for the send tool: the level of the tool's action group if a
 * person set one, else the level on the integration. Read refuses, Draft waits for an approved
 * draft, Full sends. Against real Postgres, with the real group map.
 */

async function setup(
	provider: string,
	access: 'read' | 'draft' | 'read_write',
	groups?: GroupLevels,
) {
	const human = getTestActorId()
	const ws = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: ws.id, actorId: agent.id, role: 'member' })
	const [integration] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider,
			status: 'active',
			credentials: 'x',
			defaultAgentAccess: 'read',
			createdBy: human,
		})
		.returning()
	if (!integration) throw new Error('integration was not inserted')
	await insertAgentGrant(db, {
		workspaceId: ws.id,
		integrationId: integration.id,
		actorId: agent.id,
		access,
		groupLevels: groups,
		createdBy: human,
	})
	return (tool: string) =>
		decideSend(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			integrationId: integration.id,
			tool,
			conversationId: null,
		})
}

describe("the send gate follows the level of the tool's group (Integration)", () => {
	it('LinkedIn at Full with posts at Draft: a post waits, a message goes out', async () => {
		const decide = await setup('linkedin-unipile', 'read_write', { posts: 'draft' })
		expect(await decide('publish_post')).toBe('needs_approval')
		expect(await decide('edit_post')).toBe('needs_approval')
		expect(await decide('send_message')).toBe('send_now')
		expect(await decide('send_connection_request')).toBe('send_now')
	})

	it('LinkedIn at Full with messages at Read: a message is refused, a post goes out', async () => {
		const decide = await setup('linkedin-unipile', 'read_write', { messages: 'read' })
		expect(await decide('send_message')).toBe('denied')
		expect(await decide('reply')).toBe('denied')
		expect(await decide('publish_post')).toBe('send_now')
	})

	it('LinkedIn at Draft with posts at Full: a post goes out, a message waits', async () => {
		const decide = await setup('linkedin-unipile', 'draft', { posts: 'read_write' })
		expect(await decide('publish_post')).toBe('send_now')
		expect(await decide('send_message')).toBe('needs_approval')
	})

	it('a LinkedIn name with the per-identity prefix is judged like the bare verb', async () => {
		const decide = await setup('linkedin-unipile', 'read_write', { posts: 'draft' })
		expect(await decide('linkedin-acc-me__publish_post')).toBe('needs_approval')
	})

	it('Slack messages at Draft under Full, and Gmail send at Read under Full', async () => {
		const slack = await setup('slack', 'read_write', { messages: 'draft' })
		expect(await slack('slack_send_message')).toBe('needs_approval')
		expect(await slack('slack_update_message')).toBe('needs_approval')
		const gmail = await setup('gmail', 'read_write', { send: 'read' })
		expect(await gmail('gmail_send_email')).toBe('denied')
	})

	it('Resend at Full with own address email at Draft: every send tool in the group waits', async () => {
		const decide = await setup('resend', 'read_write', { own_address_email: 'draft' })
		for (const tool of [
			'resend_send_email',
			'send-email',
			'send-broadcast',
			'forward-inbox-thread-email',
		]) {
			expect(await decide(tool), tool).toBe('needs_approval')
		}
	})

	it('a row with no groups decides by its level for every tool, as before', async () => {
		for (const [level, expected] of [
			['read', 'denied'],
			['draft', 'needs_approval'],
			['read_write', 'send_now'],
		] as const) {
			const decide = await setup('linkedin-unipile', level)
			expect(await decide('publish_post'), level).toBe(expected)
			expect(await decide('send_message'), level).toBe(expected)
		}
	})
})
