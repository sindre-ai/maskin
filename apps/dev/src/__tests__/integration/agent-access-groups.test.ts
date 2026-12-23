import {
	type GroupLevels,
	agentChatGrants,
	conversations,
	integrations,
	workspaceMembers,
} from '@maskin/db/schema'
import { describe, expect, it, vi } from 'vitest'

const { inPilotMock } = vi.hoisted(() => ({ inPilotMock: vi.fn(async () => false) }))
vi.mock('../../lib/session-flow', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/session-flow')>()),
	isSessionInPilot: inPilotMock,
}))

import {
	attachesServer,
	listAgentAccess,
	loadAgentLevels,
	resolveEffectiveLevel,
} from '../../lib/integrations/agent-access'
import { insertActor, insertAgentGrant, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * Action groups inside one access row, against real Postgres: where the group levels are read
 * from, that a chat Allow lifts the level and never a group a person set, the pilot cap, and that
 * the level the gate judges with and the access list agree.
 */

const LINKEDIN = 'linkedin-unipile'
const POST = 'linkedin-acc-me__publish_post'
const MESSAGE = 'linkedin-acc-me__send_message'
const COMMENT = 'linkedin-acc-me__comment_on_post'
const DELETE = 'linkedin-acc-me__delete_post'
const READ = 'linkedin-acc-me__get_profile'

async function setup(over: Partial<typeof integrations.$inferInsert> = {}) {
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
			provider: LINKEDIN,
			status: 'active',
			credentials: 'x',
			defaultAgentAccess: 'read',
			createdBy: human,
			...over,
		})
		.returning()
	if (!integration) throw new Error('integration was not inserted')
	const grant = (access: 'none' | 'read' | 'draft' | 'read_write', groupLevels?: GroupLevels) =>
		insertAgentGrant(db, {
			workspaceId: ws.id,
			integrationId: integration.id,
			actorId: agent.id,
			access,
			createdBy: human,
			groupLevels,
		})
	/** What the gate judges with: the level for the integration as a whole, a post and a message. */
	const levels = async (opts: Parameters<typeof loadAgentLevels>[4] = {}) => {
		const l = await loadAgentLevels(db, ws.id, integration.id, agent.id, opts)
		if (!l) throw new Error('integration not found')
		return {
			whole: l.forTool(null),
			post: l.forTool(POST),
			message: l.forTool(MESSAGE),
			comment: l.forTool(COMMENT),
			delete: l.forTool(DELETE),
			read: l.forTool(READ),
		}
	}
	/** The groups the access list reports for the agent on this integration. */
	const listed = async () =>
		(await listAgentAccess(db, ws.id, agent.id)).find((r) => r.integrationId === integration.id)
	return { human, ws, agent, integration, grant, levels, listed }
}

describe('group levels in the access row', () => {
	it('reads the same as before for a row with no groups', async () => {
		const s = await setup()
		expect(await s.levels()).toMatchObject({ whole: 'read', post: 'read', message: 'read' })
		await s.grant('read_write')
		expect(await s.levels()).toMatchObject({
			whole: 'read_write',
			post: 'read_write',
			message: 'read_write',
			delete: 'read_write',
		})
		expect((await s.listed())?.groups).toEqual({})
		expect(await resolveEffectiveLevel(db, s.ws.id, s.integration.id, s.agent.id, null)).toBe(
			'read_write',
		)
	})

	it("uses the agent's own groups, above or below its level", async () => {
		const s = await setup()
		await s.grant('read', { posts: 'read_write' })
		expect(await s.levels()).toMatchObject({
			whole: 'read',
			post: 'read_write',
			message: 'read',
			read: 'read',
		})
		expect((await s.listed())?.groups).toEqual({ posts: 'read_write' })

		await s.grant('read_write', { messages: 'read' })
		expect(await s.levels()).toMatchObject({
			whole: 'read_write',
			post: 'read_write',
			message: 'read',
			read: 'read_write',
		})
	})

	it('takes the integration default groups for an agent with no row, and keeps them under a row that sets no group', async () => {
		const s = await setup({
			defaultAgentAccess: 'read_write',
			defaultGroupLevels: { messages: 'draft' },
		})
		expect(await s.levels()).toMatchObject({
			whole: 'read_write',
			message: 'draft',
			post: 'read_write',
		})
		expect((await s.listed())?.groups).toEqual({ messages: 'draft' })
		// A row that only sets its level still inherits the default's group, so a person's
		// per-action policy is not dropped by an exception for one agent.
		await s.grant('read_write')
		expect(await s.levels()).toMatchObject({ message: 'draft', post: 'read_write' })
		expect((await s.listed())?.groups).toEqual({ messages: 'draft' })
		// Its own group wins over the default.
		await s.grant('read_write', { messages: 'read_write' })
		expect(await s.levels()).toMatchObject({ message: 'read_write' })
		expect((await s.listed())?.groups).toEqual({ messages: 'read_write' })
	})

	it('never lets a default group open an agent above its own level', async () => {
		const s = await setup({
			defaultAgentAccess: 'read',
			defaultGroupLevels: { messages: 'read_write', posts: 'draft' },
		})
		// A Read agent stays Read on every tool, whatever the default groups say.
		await s.grant('read')
		expect(await s.levels()).toMatchObject({ whole: 'read', message: 'read', post: 'read' })
		expect((await s.listed())?.groups).toEqual({})
	})

	it('ignores a stored key the code does not know, and every group at level none', async () => {
		const s = await setup()
		await s.grant('read_write', { posts: 'read', removed_group: 'read' })
		expect((await s.listed())?.groups).toEqual({ posts: 'read' })
		expect(await s.levels()).toMatchObject({ post: 'read', message: 'read_write' })
		await s.grant('none')
		expect(await s.levels()).toMatchObject({ whole: 'none', post: 'none' })
		expect((await s.listed())?.groups).toEqual({})
	})

	it('reads a level a group cannot take as Read', async () => {
		const s = await setup()
		await s.grant('read_write', { withdraw_delete: 'draft' })
		expect(await s.levels()).toMatchObject({ delete: 'read', post: 'read_write' })
	})

	it('does not read groups on a provider that has none', async () => {
		const s = await setup({ provider: 'linear' })
		await s.grant('read', { posts: 'read_write' })
		expect(await s.levels()).toMatchObject({ post: 'read' })
		expect((await s.listed())?.groups).toEqual({})
	})
})

describe('a chat Allow with groups', () => {
	async function allowThisChat(s: Awaited<ReturnType<typeof setup>>) {
		const [conversation] = await db
			.insert(conversations)
			.values({ workspaceId: s.ws.id, title: 'Chat', createdBy: s.human })
			.returning()
		if (!conversation) throw new Error('conversation was not inserted')
		await db.insert(agentChatGrants).values({
			workspaceId: s.ws.id,
			integrationId: s.integration.id,
			actorId: s.agent.id,
			conversationId: conversation.id,
			createdBy: s.human,
			expiresAt: new Date(Date.now() + 3_600_000),
		})
		return conversation.id
	}

	it('lifts the integration level and never raises a group a person set', async () => {
		const s = await setup()
		await s.grant('read', { messages: 'read' })
		const conversationId = await allowThisChat(s)
		expect(await s.levels()).toMatchObject({ whole: 'read', post: 'read', message: 'read' })
		// The Allow opens a post (no group set, follows the lifted level), but a person who blocked
		// messages stays blocked in the Allowed chat.
		// LinkedIn sends through Draft tools, so an Allow lifts to Draft, not Full.
		expect(await s.levels({ conversationId })).toMatchObject({
			whole: 'draft',
			post: 'draft',
			message: 'read',
		})
	})

	it('brings back no group when it lifts a level that was none', async () => {
		const s = await setup()
		await s.grant('none', { posts: 'read' })
		const conversationId = await allowThisChat(s)
		// An Allow lifts a connected integration from none, as before. Level none switches the groups
		// off, so the lifted level stands alone.
		expect(await s.levels({ conversationId })).toMatchObject({
			whole: 'draft',
			post: 'draft',
		})
	})
})

describe('a flow in pilot caps sends at Draft per group', () => {
	it('caps a Full group and a group that follows a Full level, and leaves the rest', async () => {
		const s = await setup()
		await s.grant('read_write', { posts: 'read_write', withdraw_delete: 'read_write' })
		inPilotMock.mockResolvedValue(true)
		expect(await s.levels({ forSendSessionId: 'session-1' })).toMatchObject({
			post: 'draft',
			message: 'draft',
			comment: 'draft',
			// No draft path: unchanged, its writes wait through the pilot hold.
			delete: 'read_write',
			// Not in a group: it follows the provider, which has a draft path, so Full caps to Draft.
			read: 'draft',
		})
		inPilotMock.mockResolvedValue(false)
		expect(await s.levels({ forSendSessionId: 'session-1' })).toMatchObject({
			post: 'read_write',
			message: 'read_write',
		})
	})

	it('caps a group set at Full above a Read level, and never raises one', async () => {
		const s = await setup()
		await s.grant('read', { posts: 'read_write', messages: 'read' })
		inPilotMock.mockResolvedValue(true)
		expect(await s.levels({ forSendSessionId: 'session-1' })).toMatchObject({
			whole: 'read',
			post: 'draft',
			message: 'read',
		})
	})
})

describe('the access list and the gate agree', () => {
	it('lists the groups the gate judges with, and attaches LinkedIn at Read with posts at Full', async () => {
		const s = await setup()
		await s.grant('read', { posts: 'read_write' })
		const row = await s.listed()
		expect(row).toMatchObject({ access: 'read', groups: { posts: 'read_write' } })
		const gate = await s.levels()
		// The access list shows the integration level, and the gate judges a post at its group's.
		expect(gate.whole).toBe(row?.access)
		expect(gate.post).toBe('read_write')
		expect(
			attachesServer(
				{
					providerMode: 'registered',
					status: 'active',
					exposed: true,
					access: row?.access ?? 'none',
				},
				true,
			),
		).toBe(true)
	})

	it('lists no groups and does not attach at level none', async () => {
		const s = await setup()
		await s.grant('none', { posts: 'read_write' })
		const row = await s.listed()
		expect(row).toMatchObject({ access: 'none', groups: {} })
		expect(
			attachesServer(
				{
					providerMode: 'registered',
					status: 'active',
					exposed: true,
					access: row?.access ?? 'none',
				},
				true,
			),
		).toBe(false)
		expect((await s.levels()).post).toBe('none')
	})
})
