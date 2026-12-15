import type { Database } from '@maskin/db'
import { heldSends, workspaceMembers } from '@maskin/db/schema'
import { eq, sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { cancelHeldSend } from '../../lib/held-sends/cancel'
import { holdSend } from '../../lib/held-sends/hold'
import {
	type HeldSendSender,
	type HeldSendTarget,
	registerHeldSendSender,
	releaseDueSends,
	unregisterHeldSendSender,
} from '../../lib/held-sends/release'
import { setMandateRow } from '../../lib/mandates/rows'
import { buildObjectPreview } from '../../lib/object-preview'
import { insertActor, insertObject, insertResendSendAccess, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * Every kind the send gate covers, end to end against real Postgres: a Do and tell send waits for
 * its release time and then goes through the sender registered for that kind, and a cancel before
 * release sends nothing. The per-kind sender is a stub; what this proves is that the held row, the
 * sweeper and the registered sender line up for every kind the gate can hold, not that a provider
 * accepts the call.
 */
const KINDS: string[] = [
	'email',
	'agent_email',
	'slack_message',
	'linkedin_message',
	'linkedin_inmail',
	'linkedin_connection_request',
	'linkedin_post',
	'linkedin_comment',
	'linkedin_comment_reply',
	'linkedin_post_edit',
]

afterEach(() => {
	for (const kind of KINDS) unregisterHeldSendSender(kind)
})

async function setup(kind: string) {
	const human = getTestActorId()
	const workspace = await insertWorkspace(db, human)
	const author = await insertActor(db, { type: 'agent', name: `Author ${kind}` })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: workspace.id, actorId: author.id, role: 'member' })
	const integrationId = await insertResendSendAccess(db, {
		workspaceId: workspace.id,
		actorId: author.id,
		access: 'read_write',
		createdBy: human,
	})
	// Every kind gets its own workspace, object and mandate row, so each hold stands alone.
	const draft = await insertObject(db, workspace.id, author.id, {
		type: 'task',
		status: 'todo',
		content: 'Hi Ada,\n\nThursday works.',
		metadata: { kind: 'email', to: 'Ada Lovelace <ada@example.com>', subject: 'Thursday' },
	})
	if (!draft) throw new Error('draft was not inserted')
	const preview = buildObjectPreview(draft)
	if (!preview) throw new Error('no preview')
	const rowId = await setMandateRow(db, {
		workspaceId: workspace.id,
		actorId: human,
		agentId: author.id,
		kind,
		audience: 'existing_thread',
		initiator: null,
		tier: 'do_and_tell',
	})
	return { human, workspace, author, integrationId, draft, rowId, hash: preview.content_hash }
}
type Setup = Awaited<ReturnType<typeof setup>>

async function hold(s: Setup, kind: string) {
	return holdSend(db, {
		workspaceId: s.workspace.id,
		agentId: s.author.id,
		kind,
		objectId: s.draft.id,
		objectType: s.draft.type,
		contentHash: s.hash,
		authorActorId: s.author.id,
		mandateId: s.rowId,
		tier: 'do_and_tell',
		audience: 'existing_thread',
		integrationId: s.integrationId,
	})
}

async function windowPasses(id: string) {
	await db
		.update(heldSends)
		.set({ releaseAt: sql`now() - interval '1 second'` })
		.where(eq(heldSends.id, id))
}

const statusOf = async (id: string) =>
	(await db.select().from(heldSends).where(eq(heldSends.id, id)))[0]

function useSender(s: Setup, kind: string) {
	const sender = vi.fn<HeldSendSender>(async () => ({ outcome: 'sent' }))
	const target: HeldSendTarget = async (_d: Database, held) =>
		held.integrationId
			? { integrationId: held.integrationId, tool: 'resend_send_email' }
			: { integrationId: s.integrationId, tool: 'resend_send_email' }
	registerHeldSendSender(kind, sender, target)
	return sender
}

describe.each(KINDS)('a Do and tell %s', (kind) => {
	it('waits for its release time, then goes through the sender for its kind', async () => {
		const s = await setup(kind)
		const sender = useSender(s, kind)
		const held = await hold(s, kind)
		expect(held.status).toBe('held')

		expect(await releaseDueSends(db)).toMatchObject({ released: 0, asked: 0 })
		expect(sender).not.toHaveBeenCalled()

		await windowPasses(held.id)
		expect(await releaseDueSends(db)).toMatchObject({ released: 1 })
		expect(sender).toHaveBeenCalledTimes(1)
		expect((await statusOf(held.id))?.status).toBe('released')
	})

	it('sends nothing when a person cancels before release', async () => {
		const s = await setup(kind)
		const sender = useSender(s, kind)
		const held = await hold(s, kind)

		const out = await cancelHeldSend(db, {
			workspaceId: s.workspace.id,
			heldSendId: held.id,
			actorId: s.human,
			reason: 'wrong',
		})
		expect(out.ok).toBe(true)

		await windowPasses(held.id)
		expect(await releaseDueSends(db)).toMatchObject({ released: 0 })
		expect(sender).not.toHaveBeenCalled()
		expect((await statusOf(held.id))?.status).toBe('cancelled')
	})
})
