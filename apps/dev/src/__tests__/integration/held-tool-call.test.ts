import type { Database } from '@maskin/db'
import { heldSends, integrations, workspaceMembers } from '@maskin/db/schema'
import { eq, sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { cancelHeldSend } from '../../lib/held-sends/cancel'
import { TOOL_CALL_KIND } from '../../lib/held-sends/hold'
import {
	type HeldSendSender,
	registerHeldSendSender,
	releaseDueSends,
	unregisterHeldSendSender,
} from '../../lib/held-sends/release'
import {
	heldToolCallMessage,
	holdToolCall,
	isDelayedToolCall,
	toolCallHash,
} from '../../lib/held-sends/tool-call'
import { stopAgent } from '../../lib/mandates/resolver'
import { insertActor, insertAgentGrant, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * The delay before a call goes out: a Dinero call that emails a customer is held with its tool name
 * and arguments, and the sweep replays it when the window ends, after the agent's level, pause and
 * caps are read again. The sender is a stub; what this proves is the hold, the recheck at release,
 * and that the arguments (financial data) are gone once the row settles or is cancelled.
 */

afterEach(() => unregisterHeldSendSender(TOOL_CALL_KIND))

const ARGS = {
	organizationId: 123,
	invoiceGuid: '11111111-1111-4111-8111-111111111111',
	timestamp: '2027-01-01T10:00:00Z',
}

async function setup() {
	const human = getTestActorId()
	const workspace = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent', name: 'Invoice agent' })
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
type Setup = Awaited<ReturnType<typeof setup>>

const hold = (s: Setup, args: unknown = ARGS, toolName = 'send_invoice_email') =>
	holdToolCall(db, {
		workspaceId: s.workspace.id,
		agentId: s.agent.id,
		integrationId: s.integrationId,
		toolName,
		args,
	})

const windowPasses = (id: string) =>
	db
		.update(heldSends)
		.set({ releaseAt: sql`now() - interval '1 second'` })
		.where(eq(heldSends.id, id))

const rowOf = async (id: string) =>
	(await db.select().from(heldSends).where(eq(heldSends.id, id)))[0]

function useSender() {
	const sender = vi.fn<HeldSendSender>(async () => ({ outcome: 'sent' }))
	registerHeldSendSender(TOOL_CALL_KIND, sender)
	return sender
}

describe('which calls are delayed', () => {
	it('delays the Dinero calls that email a customer, and nothing else', () => {
		expect(isDelayedToolCall('dinero', 'send_invoice_email')).toBe(true)
		expect(isDelayedToolCall('dinero', 'send_invoice_reminder_email')).toBe(true)
		expect(isDelayedToolCall('dinero', 'add_invoice_reminder')).toBe(false)
		expect(isDelayedToolCall('dinero', 'list_invoices')).toBe(false)
		// A hosted tool server cannot be replayed from the sweep, so it is not delayed here.
		expect(isDelayedToolCall('numina', 'send_invoice_email')).toBe(false)
		expect(isDelayedToolCall('stripe', 'send_invoice_email')).toBe(false)
	})

	it('hashes the same call the same way whatever the key order, and a changed call differently', () => {
		const a = toolCallHash('i', 'send_invoice_email', { a: 1, b: { c: 2, d: 3 } })
		expect(toolCallHash('i', 'send_invoice_email', { b: { d: 3, c: 2 }, a: 1 })).toBe(a)
		expect(toolCallHash('i', 'send_invoice_email', { a: 2, b: { c: 2, d: 3 } })).not.toBe(a)
		expect(toolCallHash('i', 'send_invoice_reminder_email', { a: 1, b: { c: 2, d: 3 } })).not.toBe(
			a,
		)
	})
})

describe('a delayed tool call', () => {
	it('keeps the tool name and arguments, and names the time it goes out', async () => {
		const s = await setup()
		const held = await hold(s)
		expect(held).toMatchObject({
			kind: TOOL_CALL_KIND,
			status: 'held',
			toolName: 'send_invoice_email',
			integrationId: s.integrationId,
			objectId: s.integrationId,
			objectType: 'integration',
		})
		expect(JSON.parse(held.toolArgs ?? 'null')).toEqual(ARGS)
		expect(heldToolCallMessage(held)).toMatch(/Held until \d\d:\d\d UTC/)
		expect(heldToolCallMessage(held)).toContain('Nothing has been sent yet')
	})

	it('holds the same call once, and a different call on its own', async () => {
		const s = await setup()
		const first = await hold(s)
		expect((await hold(s)).id).toBe(first.id)
		const other = await hold(s, { ...ARGS, invoiceGuid: '22222222-2222-4222-8222-222222222222' })
		expect(other.id).not.toBe(first.id)
	})

	it('waits for its release time, goes out once, and then keeps no arguments', async () => {
		const s = await setup()
		const sender = useSender()
		const held = await hold(s)

		expect(await releaseDueSends(db)).toMatchObject({ released: 0, asked: 0 })
		expect(sender).not.toHaveBeenCalled()

		await windowPasses(held.id)
		expect(await releaseDueSends(db)).toMatchObject({ released: 1 })
		expect(sender).toHaveBeenCalledTimes(1)
		// The sender got the arguments it needs to replay the call.
		expect(JSON.parse(sender.mock.calls[0]?.[1].toolArgs ?? 'null')).toEqual(ARGS)
		const after = await rowOf(held.id)
		expect(after).toMatchObject({
			status: 'released',
			toolName: 'send_invoice_email',
			toolArgs: null,
		})
		expect(await releaseDueSends(db)).toMatchObject({ released: 0 })
	})

	it('sends nothing and keeps no arguments when a person cancels', async () => {
		const s = await setup()
		const sender = useSender()
		const held = await hold(s)

		const out = await cancelHeldSend(db, {
			workspaceId: s.workspace.id,
			heldSendId: held.id,
			actorId: s.human,
		})
		expect(out).toMatchObject({ ok: true, evalCase: false })
		expect(await rowOf(held.id)).toMatchObject({ status: 'cancelled', toolArgs: null })

		await windowPasses(held.id)
		expect(await releaseDueSends(db)).toMatchObject({ released: 0, asked: 0 })
		expect(sender).not.toHaveBeenCalled()
	})

	it('goes back to Ask, with no arguments kept, when the agent was paused during the window', async () => {
		const s = await setup()
		const sender = useSender()
		const held = await hold(s)
		await stopAgent(db as Database, {
			workspaceId: s.workspace.id,
			agentId: s.agent.id,
			stoppedBy: null,
			reason: 'Paused after 14 sends',
		})

		await windowPasses(held.id)
		expect(await releaseDueSends(db)).toMatchObject({ released: 0, asked: 1 })
		expect(sender).not.toHaveBeenCalled()
		expect(await rowOf(held.id)).toMatchObject({
			status: 'asked',
			askCause: 'setting_changed',
			toolArgs: null,
		})
	})

	it('goes back to Ask when the agent no longer has Full access to Dinero', async () => {
		const s = await setup()
		const sender = useSender()
		const held = await hold(s)
		await insertAgentGrant(db, {
			workspaceId: s.workspace.id,
			integrationId: s.integrationId,
			actorId: s.agent.id,
			access: 'read',
		})

		await windowPasses(held.id)
		expect(await releaseDueSends(db)).toMatchObject({ released: 0, asked: 1 })
		expect(sender).not.toHaveBeenCalled()
		expect(await rowOf(held.id)).toMatchObject({
			status: 'asked',
			askCause: 'rule_changed',
			toolArgs: null,
		})
	})

	it('goes back to Ask when the sender is refused, and keeps no arguments', async () => {
		const s = await setup()
		registerHeldSendSender(TOOL_CALL_KIND, async () => ({ outcome: 'refused', reason: 'no' }))
		const held = await hold(s)
		await windowPasses(held.id)
		expect(await releaseDueSends(db)).toMatchObject({ released: 0, asked: 1 })
		expect(await rowOf(held.id)).toMatchObject({
			status: 'asked',
			askCause: 'send_refused',
			toolArgs: null,
		})
	})
})
