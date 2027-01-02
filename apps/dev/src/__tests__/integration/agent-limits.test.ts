import { agentCaps, heldSends, integrations, workspaceMembers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { cancelHeldSend } from '../../lib/held-sends/cancel'
import { holdToolCall } from '../../lib/held-sends/tool-call'
import { loadActivityToday, setAgentLimits } from '../../lib/mandates/agent-limits'
import { countAllowedCall } from '../../lib/mandates/resolver'
import { insertActor, insertAgentGrant, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * Activity today and the limits a person sets for one agent (task "Cap sends and spend, pause on
 * bursts", part c): the counts read from the same counter the gate uses, the calls that wait with
 * a Cancel, and the cancel window the next hold uses. Against real Postgres, so the check on the
 * window column and the conflict update are the database's own.
 */

async function setup() {
	const human = getTestActorId()
	const workspace = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent', name: 'Limits agent' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: workspace.id, actorId: agent.id, role: 'member' })
	const [integration] = await db
		.insert(integrations)
		.values({
			workspaceId: workspace.id,
			provider: 'dinero',
			status: 'active',
			credentials: 'x',
			defaultAgentAccess: 'read',
			createdBy: human,
		})
		.returning()
	if (!integration) throw new Error('integration was not inserted')
	await insertAgentGrant(db, {
		workspaceId: workspace.id,
		integrationId: integration.id,
		actorId: agent.id,
		access: 'read_write',
		createdBy: human,
	})
	return { human, workspace, agent, integrationId: integration.id }
}

describe('loadActivityToday', () => {
	it('counts sends against the default cap and against the one a person picked', async () => {
		const s = await setup()
		const ids = { workspaceId: s.workspace.id, agentId: s.agent.id }
		for (let i = 0; i < 3; i++) {
			await countAllowedCall(db, { ...ids, capability: 'email', tag: 'send' })
		}
		const before = await loadActivityToday(db, ids)
		expect(before.counts).toEqual([{ capability: 'email', tag: 'send', used: 3, limit: 20 }])
		expect(before.counted).toHaveLength(3)
		expect(before.spend).toEqual({ used_kr: 0, limit_kr: 500 })

		await setAgentLimits(db, {
			...ids,
			setBy: s.human,
			limits: { send_cap: 10, spend_cap: 'none' },
		})
		const after = await loadActivityToday(db, ids)
		expect(after.counts[0]?.limit).toBe(10)
		expect(after.spend.limit_kr).toBeNull()
		expect(after.set).toEqual({ send_cap: 10, spend_cap: 'none', cancel_window_minutes: null })
	})

	it('lists a held call with a Cancel while it waits, and drops it once cancelled', async () => {
		const s = await setup()
		const ids = { workspaceId: s.workspace.id, agentId: s.agent.id }
		const held = await holdToolCall(db, {
			...ids,
			integrationId: s.integrationId,
			toolName: 'send_invoice_email',
			args: { invoiceGuid: '11111111-1111-4111-8111-111111111111' },
		})
		const waiting = await loadActivityToday(db, ids)
		expect(waiting.waiting).toHaveLength(1)
		expect(waiting.waiting[0]).toMatchObject({
			id: held.id,
			tool_name: 'send_invoice_email',
			cancel: true,
		})
		// Ids, kinds and times only: the arguments are not in the answer.
		expect(JSON.stringify(waiting)).not.toContain('invoiceGuid')

		await cancelHeldSend(db, { heldSendId: held.id, workspaceId: s.workspace.id, actorId: s.human })
		const cancelled = await loadActivityToday(db, ids)
		expect(cancelled.waiting).toEqual([])
	})

	it('keeps a call that went back to Ask in the list, with no Cancel and no arguments', async () => {
		const s = await setup()
		const ids = { workspaceId: s.workspace.id, agentId: s.agent.id }
		const held = await holdToolCall(db, {
			...ids,
			integrationId: s.integrationId,
			toolName: 'send_invoice_email',
			args: { invoiceGuid: '22222222-2222-4222-8222-222222222222' },
		})
		await db
			.update(heldSends)
			.set({ status: 'asked', askCause: 'setting_changed', settledAt: new Date(), toolArgs: null })
			.where(eq(heldSends.id, held.id))
		const after = await loadActivityToday(db, ids)
		expect(after.waiting).toHaveLength(1)
		expect(after.waiting[0]).toMatchObject({
			id: held.id,
			cancel: false,
			status_line: 'Not sent, back to a person',
			ask_cause: 'setting_changed',
		})
	})
})

describe('the cancel window of one agent', () => {
	it('defaults to 15 minutes and applies to the next hold once a person picks 5', async () => {
		const s = await setup()
		const ids = { workspaceId: s.workspace.id, agentId: s.agent.id }
		expect((await loadActivityToday(db, ids)).cancel_window_minutes).toBe(15)
		const first = await holdToolCall(db, {
			...ids,
			integrationId: s.integrationId,
			toolName: 'send_invoice_email',
			args: { n: 1 },
		})
		expect(first.windowSeconds).toBe(900)

		await setAgentLimits(db, { ...ids, setBy: s.human, limits: { cancel_window_minutes: 5 } })
		const second = await holdToolCall(db, {
			...ids,
			integrationId: s.integrationId,
			toolName: 'send_invoice_email',
			args: { n: 2 },
		})
		expect(second.windowSeconds).toBe(300)
		// A hold that already waits keeps the window it was given.
		const [firstAgain] = await db.select().from(heldSends).where(eq(heldSends.id, first.id))
		expect(firstAgain?.windowSeconds).toBe(900)
	})

	it('keeps the other limits when only one field is sent, and null puts it back to the default', async () => {
		const s = await setup()
		const ids = { workspaceId: s.workspace.id, agentId: s.agent.id }
		await setAgentLimits(db, {
			...ids,
			setBy: s.human,
			limits: { send_cap: 50, cancel_window_minutes: 1 },
		})
		await setAgentLimits(db, { ...ids, setBy: s.human, limits: { spend_cap: 2000 } })
		expect((await loadActivityToday(db, ids)).set).toEqual({
			send_cap: 50,
			spend_cap: 2000,
			cancel_window_minutes: 1,
		})
		await setAgentLimits(db, { ...ids, setBy: s.human, limits: { cancel_window_minutes: null } })
		expect((await loadActivityToday(db, ids)).cancel_window_minutes).toBe(15)
	})

	it('refuses a window the page does not offer, in the database itself', async () => {
		const s = await setup()
		await expect(
			db.insert(agentCaps).values({
				workspaceId: s.workspace.id,
				agentId: s.agent.id,
				cancelWindowMinutes: 7,
			}),
		).rejects.toThrow()
	})
})
