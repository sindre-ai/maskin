import { randomUUID } from 'node:crypto'
import type { Database } from '@maskin/db'
import {
	agentGrants,
	capabilityGrants,
	integrations,
	sessions,
	workspaceMembers,
} from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { loadAgentLevels } from '../../lib/integrations/agent-access'
import {
	allowCredentialForAgents,
	allowCredentialInChat,
	credentialCapability,
} from '../../lib/mandates/credential-grants'
import { applyWorkspaceMove } from '../../lib/mandates/grant-move'
import { lowerNamedRowTraced } from '../../lib/mandates/named-row'
import { resolveToolAccess } from '../../lib/mandates/resolve-tool'
import { loadMandateRows } from '../../lib/mandates/rows'
import { resolveObjectWriteRung } from '../../lib/object-write-rung'
import { decideSend } from '../../lib/send-gate'
import { buildSession, insertActor, insertConversation, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * Every door answers a moved workspace from the grants table, and never from the old level or rule
 * rows: change one rung, ask again at once, and the answer follows. The old rows are left as the
 * frozen record, and a test changes them on purpose to show nothing reads them.
 */

async function moved() {
	const human = getTestActorId()
	const ws = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: ws.id, actorId: agent.id, role: 'member' })
	const [slack] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'slack',
			status: 'active',
			credentials: 'x',
			defaultAgentAccess: 'read',
			createdBy: human,
		})
		.returning()
	if (!slack) throw new Error('integration was not inserted')
	await db.insert(agentGrants).values({
		workspaceId: ws.id,
		integrationId: slack.id,
		actorId: agent.id,
		access: 'read_write',
	})
	await applyWorkspaceMove(db, { workspaceId: ws.id })
	return { human, ws, agent, slack }
}

type Moved = Awaited<ReturnType<typeof moved>>

const setRung = (m: Moved, capability: string, rung: 'off' | 'read' | 'ask' | 'do') =>
	db
		.update(capabilityGrants)
		.set({ rung })
		.where(
			and(
				eq(capabilityGrants.workspaceId, m.ws.id),
				eq(capabilityGrants.agentId, m.agent.id),
				eq(capabilityGrants.capability, capability),
				eq(capabilityGrants.narrows, false),
			),
		)

/** The old row, changed on purpose: nothing may read it once the workspace has moved. */
const freezeOldRowAtNone = (m: Moved) =>
	db
		.update(agentGrants)
		.set({ access: 'none' })
		.where(and(eq(agentGrants.integrationId, m.slack.id), eq(agentGrants.actorId, m.agent.id)))

const levelOf = async (m: Moved, tool: string | null, conversationId?: string | null) =>
	(await loadAgentLevels(db, m.ws.id, m.slack.id, m.agent.id, { conversationId }))?.forTool(tool)

describe('the send door reads grants', () => {
	it('follows the grant rung on the next try, whatever the old row says', async () => {
		const m = await moved()
		await freezeOldRowAtNone(m)
		const send = () =>
			decideSend(db, {
				workspaceId: m.ws.id,
				agentId: m.agent.id,
				integrationId: m.slack.id,
				tool: 'slack_send_message',
				conversationId: null,
			})
		expect(await send()).toBe('send_now')
		await setRung(m, 'slack_message', 'ask')
		expect(await send()).toBe('needs_approval')
		await setRung(m, 'slack_message', 'off')
		expect(await send()).toBe('denied')
		await setRung(m, 'slack_message', 'do')
		expect(await send()).toBe('send_now')
	})
})

describe('the tool doors read grants', () => {
	it('hosted tool, gateway and proxy get the level of the grant, per tool group', async () => {
		const m = await moved()
		await freezeOldRowAtNone(m)
		expect(await levelOf(m, 'slack_send_message')).toBe('read_write')
		expect(await levelOf(m, 'slack_add_reaction')).toBe('read_write')
		await setRung(m, 'slack_message', 'read')
		// The messages group is lower; every other tool of the integration follows its own grant.
		expect(await levelOf(m, 'slack_send_message')).toBe('read')
		expect(await levelOf(m, 'slack_add_reaction')).toBe('read_write')
		await setRung(m, 'tool:slack', 'off')
		expect(await levelOf(m, null)).toBe('none')
	})

	it('a call is answered from the rung: allowed at Do, refused at Read, with no session held for no one', async () => {
		const m = await moved()
		await freezeOldRowAtNone(m)
		const [session] = await db
			.insert(sessions)
			.values(buildSession({ workspaceId: m.ws.id, actorId: m.agent.id, createdBy: m.human }))
			.returning()
		if (!session) throw new Error('no session')
		const call = async (door: 'hosted_tool' | 'gateway' | 'github_proxy') => {
			const access = (await levelOf(m, 'slack_add_reaction')) ?? 'none'
			return resolveToolAccess({
				db: db as Database,
				workspaceId: m.ws.id,
				actorId: m.agent.id,
				integrationId: m.slack.id,
				provider: 'slack',
				providerLabel: 'Slack',
				tool: 'slack__slack_add_reaction',
				name: 'slack_add_reaction',
				args: {},
				access,
				sessionId: session.id,
				door,
			})
		}
		for (const door of ['hosted_tool', 'gateway', 'github_proxy'] as const) {
			await setRung(m, 'tool:slack', 'do')
			expect((await call(door)).answer).toBe('allow')
			await setRung(m, 'tool:slack', 'read')
			expect((await call(door)).answer).toBe('refuse')
		}
	})

	it('an agent added after the move follows the default row, and an agent nobody granted gets Off', async () => {
		const m = await moved()
		const later = await insertActor(db, { type: 'agent' })
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: m.ws.id, actorId: later.id, role: 'member' })
		const levels = await loadAgentLevels(db, m.ws.id, m.slack.id, later.id)
		// The integration default was Read, so the default row is Read.
		expect(levels?.forTool(null)).toBe('read')
		await db
			.delete(capabilityGrants)
			.where(
				and(
					eq(capabilityGrants.workspaceId, m.ws.id),
					eq(capabilityGrants.capability, 'tool:slack'),
				),
			)
		const none = await loadAgentLevels(db, m.ws.id, m.slack.id, later.id)
		expect(none?.forTool(null)).toBe('none')
	})

	it('a chat lift counts in its own chat only', async () => {
		const m = await moved()
		await setRung(m, 'tool:slack', 'ask')
		const chat = await insertConversation(db, m.ws.id, m.human)
		const other = await insertConversation(db, m.ws.id, m.human)
		await db.insert(capabilityGrants).values({
			workspaceId: m.ws.id,
			agentId: m.agent.id,
			capability: 'tool:slack',
			rung: 'do',
			source: 'person',
			conversationId: chat?.id,
			expiresAt: new Date(Date.now() + 60 * 60 * 1000),
		})
		expect(await levelOf(m, null, chat?.id)).toBe('read_write')
		expect(await levelOf(m, null, other?.id)).toBe('draft')
		expect(await levelOf(m, null, null)).toBe('draft')
	})
})

describe('the rules read grants', () => {
	it('loadMandateRows returns the exceptions of the grants, and cancel lowers what the next decision reads', async () => {
		const m = await moved()
		// After the move a rule is a grant: the old table takes no more writes.
		const [exception] = await db
			.insert(capabilityGrants)
			.values({
				workspaceId: m.ws.id,
				agentId: null,
				capability: 'slack_message',
				rung: 'do_and_tell',
				narrows: true,
				source: 'person',
			})
			.returning()
		if (!exception) throw new Error('exception was not inserted')
		expect((await loadMandateRows(db, m.ws.id)).find((r) => r.id === exception.id)?.tier).toBe(
			'do_and_tell',
		)
		await db.transaction((tx) =>
			lowerNamedRowTraced(tx, { workspaceId: m.ws.id, rowId: exception.id, cause: 'cancel' }),
		)
		expect((await loadMandateRows(db, m.ws.id)).find((r) => r.id === exception.id)?.tier).toBe(
			'check_then_do',
		)
	})
})

describe('the object write door reads grants', () => {
	it('no grant is Do, and a rung changed in the grants follows at once', async () => {
		const m = await moved()
		const action = {
			agentId: m.agent.id,
			workspaceId: m.ws.id,
			objectId: '00000000-0000-0000-0000-0000000000aa',
			objectType: 'bet',
			kinds: ['status_change' as const],
			fromStatus: 'define',
			toStatus: 'active',
			via: 'update' as const,
		}
		expect(await resolveObjectWriteRung(db as Database, action)).toBe('do')
		const [grant] = await db
			.insert(capabilityGrants)
			.values({
				workspaceId: m.ws.id,
				agentId: m.agent.id,
				capability: 'status_change',
				rung: 'ask',
				source: 'person',
			})
			.returning()
		expect(await resolveObjectWriteRung(db as Database, action)).toBe('ask')
		await db
			.update(capabilityGrants)
			.set({ rung: 'off' })
			.where(eq(capabilityGrants.id, grant?.id ?? ''))
		expect(await resolveObjectWriteRung(db as Database, action)).toBe('off')
	})
})

describe('a saved key on a moved workspace', () => {
	async function key(m: Moved) {
		const [row] = await db
			.insert(integrations)
			.values({
				workspaceId: m.ws.id,
				provider: 'custom',
				providerMode: 'byo_apikey',
				displayName: `key-${randomUUID()}`,
				status: 'active',
				credentials: 'x',
				createdBy: m.human,
			})
			.returning()
		if (!row) throw new Error('key was not inserted')
		return row
	}
	const keyLevel = async (m: Moved, id: string, conversationId?: string | null) =>
		(await loadAgentLevels(db, m.ws.id, id, m.agent.id, { conversationId }))?.forTool(null)

	it('Always allow writes a grant for that key only, and it is on', async () => {
		const m = await moved()
		const a = await key(m)
		const b = await key(m)
		expect(await keyLevel(m, a.id)).toBe('none')
		await db.transaction((tx) =>
			allowCredentialForAgents(tx, {
				workspaceId: m.ws.id,
				integrationId: a.id,
				agentIds: [m.agent.id],
				setBy: m.human,
				cause: 'Allowed from a chat card',
			}),
		)
		expect(await keyLevel(m, a.id)).toBe('read_write')
		expect(await keyLevel(m, b.id)).toBe('none')
		const grants = await db
			.select()
			.from(capabilityGrants)
			.where(eq(capabilityGrants.capability, credentialCapability(a.id)))
		expect(grants).toMatchObject([{ rung: 'do', agentId: m.agent.id, narrows: false }])
	})

	it('Allow in this chat is a lift that ends: on in that chat only, and renewed by a second Allow', async () => {
		const m = await moved()
		const a = await key(m)
		const chat = await insertConversation(db, m.ws.id, m.human)
		const other = await insertConversation(db, m.ws.id, m.human)
		const allow = (now: Date) =>
			db.transaction((tx) =>
				allowCredentialInChat(tx, {
					workspaceId: m.ws.id,
					integrationId: a.id,
					agentId: m.agent.id,
					conversationId: chat?.id ?? '',
					setBy: m.human,
					cause: 'Allowed from a chat card',
					now,
				}),
			)
		await allow(new Date())
		expect(await keyLevel(m, a.id, chat?.id)).toBe('read_write')
		expect(await keyLevel(m, a.id, other?.id)).toBe('none')
		expect(await keyLevel(m, a.id, null)).toBe('none')
		await allow(new Date())
		const lifts = await db
			.select()
			.from(capabilityGrants)
			.where(
				and(
					eq(capabilityGrants.capability, credentialCapability(a.id)),
					eq(capabilityGrants.conversationId, chat?.id ?? ''),
				),
			)
		expect(lifts).toHaveLength(1)
		expect(lifts[0]?.expiresAt?.getTime()).toBeGreaterThan(Date.now())
	})
})
