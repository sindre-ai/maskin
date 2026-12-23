import { type GroupLevels, integrations, workspaceMembers } from '@maskin/db/schema'
import { describe, expect, it } from 'vitest'
import { effectiveLevel } from '../../lib/integrations/agent-access'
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
	// The integration's setting for agents without a row (and its group policy).
	defaultGroupLevels?: GroupLevels,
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
			defaultGroupLevels: defaultGroupLevels ?? null,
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

	it('a Full row with no group of its own inherits the default send group and cannot send directly', async () => {
		const decide = await setup('gmail', 'read_write', undefined, { send: 'draft' })
		expect(await decide('gmail_send_email')).toBe('needs_approval')
		// An explicit Full on the agent's own row is the way to allow a direct send.
		const full = await setup('gmail', 'read_write', { send: 'read_write' }, { send: 'draft' })
		expect(await full('gmail_send_email')).toBe('send_now')
		// And a default Full never raises a Read agent.
		const read = await setup('gmail', 'read', undefined, { send: 'read_write' })
		expect(await read('gmail_send_email')).toBe('denied')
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

describe('Resend own address email starts at Draft (built-in level of the group)', () => {
	const SENDS = ['resend_send_email', 'send-email', 'send-batch-emails', 'send-broadcast']

	it('a) Full with no saved group: every send tool of the group waits for approval', async () => {
		const decide = await setup('resend', 'read_write')
		for (const tool of SENDS) expect(await decide(tool), tool).toBe('needs_approval')
	})

	it('b) a saved Full on the group sends directly', async () => {
		const decide = await setup('resend', 'read_write', { own_address_email: 'read_write' })
		for (const tool of SENDS) expect(await decide(tool), tool).toBe('send_now')
	})

	it('c) Read with no saved group stays Read, the built-in level never raises', async () => {
		const decide = await setup('resend', 'read')
		for (const tool of SENDS) expect(await decide(tool), tool).toBe('denied')
	})

	it('only the send group has a built-in level: other tools and other groups follow the level', async () => {
		const levelOf = (tool: string) =>
			effectiveLevel(
				{
					provider: 'resend',
					keychain: false,
					saved: 'read_write',
					groups: {},
					chatAllowed: false,
					inPilot: false,
				},
				tool,
			)
		expect(levelOf('create-contact')).toBe('read_write')
		expect(levelOf('send-email')).toBe('draft')
		for (const [provider, tool] of [
			['gmail', 'gmail_send_email'],
			['slack', 'slack_send_message'],
			['linkedin-unipile', 'publish_post'],
		] as const) {
			expect(
				effectiveLevel(
					{
						provider,
						keychain: false,
						saved: 'read_write',
						groups: {},
						chatAllowed: false,
						inPilot: false,
					},
					tool,
				),
				provider,
			).toBe('read_write')
		}
	})

	/** An agent with no row of its own: it takes the integration's default level and default groups. */
	async function agentOnDefault(defaultGroupLevels?: GroupLevels) {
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
				provider: 'resend',
				status: 'active',
				credentials: 'x',
				defaultAgentAccess: 'read_write',
				defaultGroupLevels: defaultGroupLevels ?? null,
				createdBy: human,
			})
			.returning()
		if (!integration) throw new Error('integration was not inserted')
		return decideSend(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			integrationId: integration.id,
			tool: 'resend_send_email',
			conversationId: null,
		})
	}

	it('e) a new agent with no row written resolves Draft', async () => {
		expect(await agentOnDefault()).toBe('needs_approval')
	})

	it('f) a workspace default of Full on the group applies to an agent with no group of its own', async () => {
		expect(await agentOnDefault({ own_address_email: 'read_write' })).toBe('send_now')
	})

	it('g) a chat Allow never lifts own address email above Draft', () => {
		const inputs = (saved: 'none' | 'read' | 'draft' | 'read_write') => ({
			provider: 'resend',
			keychain: false,
			saved,
			groups: {},
			chatAllowed: true,
			inPilot: false,
		})
		for (const saved of ['read', 'draft', 'read_write'] as const) {
			expect(effectiveLevel(inputs(saved), 'resend_send_email'), saved).toBe('draft')
		}
		// A person's saved Full is not something the chat changes.
		expect(
			effectiveLevel(
				{ ...inputs('read_write'), groups: { own_address_email: 'read_write' } },
				'send-email',
			),
		).toBe('read_write')
	})
})
