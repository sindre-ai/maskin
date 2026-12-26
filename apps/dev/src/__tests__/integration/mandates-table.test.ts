import { mandates, workspaceMembers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import {
	MandateWriteRefused,
	loadMandateRows,
	lowerMandateRow,
	removeMandateRow,
	setMandateRow,
} from '../../lib/mandates/rows'
import { insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

async function insertAgent(workspaceId: string) {
	const agent = await insertActor(db, { type: 'agent' })
	await db.insert(workspaceMembers).values({ workspaceId, actorId: agent.id, role: 'member' })
	return agent
}

const base = {
	agentId: null,
	kind: 'email',
	audience: null,
	initiator: null,
	tier: 'ask' as const,
}

describe('the mandates table', () => {
	it('is empty for a workspace with no rows, so the group level decides alone', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		expect(await loadMandateRows(db, ws.id)).toEqual([])
	})

	it('lets an owner save a row and replaces it for the same scope', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const first = await setMandateRow(db, {
			...base,
			workspaceId: ws.id,
			actorId: getTestActorId(),
		})
		const second = await setMandateRow(db, {
			...base,
			workspaceId: ws.id,
			actorId: getTestActorId(),
			tier: 'check_then_do',
			maxAmount: 250,
		})
		expect(second).toBe(first)
		const rows = await loadMandateRows(db, ws.id)
		expect(rows).toHaveLength(1)
		expect(rows[0]).toMatchObject({ tier: 'check_then_do', maxAmount: 250, source: 'person' })
	})

	it('stores the action types of a row, and a save that leaves them out keeps them', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const actorId = getTestActorId()
		await setMandateRow(db, {
			...base,
			workspaceId: ws.id,
			actorId,
			actionTypes: ['create', 'update'],
		})
		expect((await loadMandateRows(db, ws.id))[0]?.actionTypes).toEqual(['create', 'update'])
		// A screen that does not know the field saves the row again: the list stays.
		await setMandateRow(db, { ...base, workspaceId: ws.id, actorId, tier: 'check_then_do' })
		expect((await loadMandateRows(db, ws.id))[0]).toMatchObject({
			tier: 'check_then_do',
			actionTypes: ['create', 'update'],
		})
		// Saving it as null, or as an empty list, covers every action type again.
		await setMandateRow(db, { ...base, workspaceId: ws.id, actorId, actionTypes: [] })
		expect((await loadMandateRows(db, ws.id))[0]?.actionTypes).toBeNull()
	})

	it('keeps rows for different scopes apart', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		const actorId = getTestActorId()
		await setMandateRow(db, { ...base, workspaceId: ws.id, actorId })
		await setMandateRow(db, { ...base, workspaceId: ws.id, actorId, agentId: agent.id })
		await setMandateRow(db, { ...base, workspaceId: ws.id, actorId, audience: 'warm_contact' })
		await setMandateRow(db, { ...base, workspaceId: ws.id, actorId, initiator: 'routine' })
		expect(await loadMandateRows(db, ws.id)).toHaveLength(4)
	})

	it('refuses a write from an agent, whatever its role', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertAgent(ws.id)
		await db
			.update(workspaceMembers)
			.set({ role: 'admin' })
			.where(eq(workspaceMembers.actorId, agent.id))
		await expect(
			setMandateRow(db, { ...base, workspaceId: ws.id, actorId: agent.id }),
		).rejects.toBeInstanceOf(MandateWriteRefused)
		expect(await loadMandateRows(db, ws.id)).toEqual([])
	})

	it('refuses a duplicate scope at the database, null agent, audience and initiator included', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const values = {
			workspaceId: ws.id,
			kind: 'email',
			tier: 'ask' as const,
			source: 'person' as const,
		}
		await db.insert(mandates).values(values)
		await expect(db.insert(mandates).values(values)).rejects.toThrow()
	})

	it('refuses a tier or audience outside the allowed values', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		await expect(
			db.insert(mandates).values({
				workspaceId: ws.id,
				kind: 'email',
				tier: 'always' as never,
				source: 'person',
			}),
		).rejects.toThrow()
		await expect(
			db.insert(mandates).values({
				workspaceId: ws.id,
				kind: 'email',
				tier: 'ask',
				audience: 'strangers' as never,
				source: 'person',
			}),
		).rejects.toThrow()
	})

	it('lowers a row one tier as the system and never raises one', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const id = await setMandateRow(db, {
			...base,
			workspaceId: ws.id,
			actorId: getTestActorId(),
			tier: 'do_and_tell',
		})
		expect(await lowerMandateRow(db, { rowId: id, cause: 'cancelled inside the window' })).toBe(
			'lowered',
		)
		expect((await loadMandateRows(db, ws.id))[0]).toMatchObject({
			tier: 'check_then_do',
			source: 'system',
		})
		expect(await lowerMandateRow(db, { rowId: id, cause: 'bounced' })).toBe('lowered')
		expect((await loadMandateRows(db, ws.id))[0]?.tier).toBe('ask')
		expect(await lowerMandateRow(db, { rowId: id, cause: 'again' })).toBe('unchanged')
		const [stored] = await db.select().from(mandates).where(eq(mandates.id, id))
		expect(stored?.cause).toBe('bounced')
	})

	it('marks a row earned when a person accepts the standing-rule offer', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const id = await setMandateRow(db, {
			...base,
			workspaceId: ws.id,
			actorId: getTestActorId(),
			tier: 'check_then_do',
			source: 'earned',
		})
		const [stored] = await db.select().from(mandates).where(eq(mandates.id, id))
		expect(stored?.source).toBe('earned')
	})

	it('lets an owner revoke a row, and refuses an agent', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const id = await setMandateRow(db, {
			...base,
			workspaceId: ws.id,
			actorId: getTestActorId(),
		})
		expect(
			await removeMandateRow(db, { workspaceId: ws.id, rowId: id, actorId: getTestActorId() }),
		).toBe(true)
		expect(await loadMandateRows(db, ws.id)).toEqual([])

		const agent = await insertAgent(ws.id)
		const second = await setMandateRow(db, {
			...base,
			workspaceId: ws.id,
			actorId: getTestActorId(),
		})
		await expect(
			removeMandateRow(db, { workspaceId: ws.id, rowId: second, actorId: agent.id }),
		).rejects.toBeInstanceOf(MandateWriteRefused)
		expect(await loadMandateRows(db, ws.id)).toHaveLength(1)
	})

	it('does not revoke a row of another workspace', async () => {
		const mine = await insertWorkspace(db, getTestActorId())
		const other = await insertWorkspace(db, getTestActorId())
		const rowId = await setMandateRow(db, {
			...base,
			workspaceId: other.id,
			actorId: getTestActorId(),
		})
		expect(
			await removeMandateRow(db, { workspaceId: mine.id, rowId, actorId: getTestActorId() }),
		).toBe(false)
		expect(await loadMandateRows(db, other.id)).toHaveLength(1)
	})
})
