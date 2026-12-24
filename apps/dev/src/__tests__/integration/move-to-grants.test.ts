import { loadCapabilityGrants } from '@mandat/api'
import {
	agentGrants,
	capabilityGrants,
	integrations,
	workspaceMembers,
	workspaces,
} from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import {
	GATE_READS_GRANTS,
	MoveRefused,
	applyWorkspaceMove,
	planWorkspaceMove,
} from '../../lib/mandates/grant-move'
import { buildMoveReport } from '../../lib/mandates/grant-move-report'
import { OldTablesReadOnly, isWorkspaceMoved } from '../../lib/mandates/moved-marker'
import {
	lowerNamedRowTraced,
	readNamedRowTier,
	restoreNamedRow,
} from '../../lib/mandates/named-row'
import { loadMandateRows, setMandateRow } from '../../lib/mandates/rows'
import { insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

async function setup() {
	const human = getTestActorId()
	const ws = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: ws.id, actorId: agent.id, role: 'member' })
	const [gmail] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'gmail',
			status: 'active',
			credentials: 'x',
			createdBy: human,
			defaultAgentAccess: 'read',
		})
		.returning()
	if (!gmail) throw new Error('no integration')
	await db
		.insert(agentGrants)
		.values({
			workspaceId: ws.id,
			integrationId: gmail.id,
			actorId: agent.id,
			access: 'read_write',
		})
	return { human, ws, agent, gmail }
}

describe('the move into grants', () => {
	it('is off until the gate reads grants', async () => {
		expect(GATE_READS_GRANTS).toBe(false)
		const { ws } = await setup()
		await expect(applyWorkspaceMove(db, { workspaceId: ws.id })).rejects.toBeInstanceOf(MoveRefused)
		expect(await loadCapabilityGrants(db, ws.id)).toEqual([])
		expect(await isWorkspaceMoved(db, ws.id)).toBe(false)
	})

	it('plans and reports without writing anything', async () => {
		const { ws, agent } = await setup()
		await setMandateRow(db, {
			workspaceId: ws.id,
			actorId: getTestActorId(),
			agentId: agent.id,
			kind: 'email',
			audience: null,
			initiator: null,
			tier: 'check_then_do',
		})
		const planned = await planWorkspaceMove(db, ws.id)
		expect(
			planned.built.grants.some((g) => g.capability === 'email' && g.agentId === agent.id),
		).toBe(true)
		const report = await buildMoveReport(db, { workspaceId: ws.id })
		expect(report.ok).toBe(true)
		expect(report.replay.looser).toEqual([])
		expect(await loadCapabilityGrants(db, ws.id)).toEqual([])
	})

	it('writes the grants once, marks the workspace and keeps the old rows', async () => {
		const { ws, agent } = await setup()
		const row = await setMandateRow(db, {
			workspaceId: ws.id,
			actorId: getTestActorId(),
			agentId: agent.id,
			kind: 'email',
			audience: null,
			initiator: null,
			tier: 'do_and_tell',
		})
		const first = await applyWorkspaceMove(db, { workspaceId: ws.id, gateReadsGrants: true })
		expect(first.status).toBe('moved')
		expect(first.written).toBeGreaterThan(0)
		const grants = await loadCapabilityGrants(db, ws.id)
		// The exception kept the old row's id, so a held send that names it still finds it.
		expect(grants.find((g) => g.id === row)).toMatchObject({ narrows: true, rung: 'do_and_tell' })
		expect(
			grants.find((g) => g.agentId === agent.id && g.capability === 'email' && !g.narrows)?.rung,
		).toBe('do')
		expect(await loadMandateRows(db, ws.id)).toHaveLength(1)
		const again = await applyWorkspaceMove(db, { workspaceId: ws.id, gateReadsGrants: true })
		expect(again).toEqual({ status: 'already_moved', written: 0 })
		expect(
			await db.select().from(capabilityGrants).where(eq(capabilityGrants.workspaceId, ws.id)),
		).toHaveLength(grants.length)
	})

	it('refuses a workspace that already has grants', async () => {
		const { ws, agent } = await setup()
		await db
			.insert(capabilityGrants)
			.values({
				workspaceId: ws.id,
				agentId: agent.id,
				capability: 'email',
				rung: 'ask',
				source: 'person',
			})
		await expect(
			applyWorkspaceMove(db, { workspaceId: ws.id, gateReadsGrants: true }),
		).rejects.toBeInstanceOf(MoveRefused)
		expect(await isWorkspaceMoved(db, ws.id)).toBe(false)
	})

	it('makes the old rules read-only once moved, and leaves other workspaces alone', async () => {
		const a = await setup()
		const b = await setup()
		await applyWorkspaceMove(db, { workspaceId: a.ws.id, gateReadsGrants: true })
		const write = (workspaceId: string) =>
			setMandateRow(db, {
				workspaceId,
				actorId: getTestActorId(),
				agentId: null,
				kind: 'email',
				audience: null,
				initiator: null,
				tier: 'ask',
			})
		await expect(write(a.ws.id)).rejects.toBeInstanceOf(OldTablesReadOnly)
		await expect(write(b.ws.id)).resolves.toBeTruthy()
		const [marker] = await db
			.select({ s: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, a.ws.id))
		expect(Object.keys((marker?.s ?? {}) as object)).toContain('grants_moved_at')
	})

	it('lowers and restores the grant a held send names after the move', async () => {
		const { ws, agent } = await setup()
		const rowId = await setMandateRow(db, {
			workspaceId: ws.id,
			actorId: getTestActorId(),
			agentId: agent.id,
			kind: 'email',
			audience: null,
			initiator: null,
			tier: 'do_and_tell',
		})
		await applyWorkspaceMove(db, { workspaceId: ws.id, gateReadsGrants: true })
		expect(await readNamedRowTier(db, { workspaceId: ws.id, agentId: agent.id, rowId })).toBe(
			'do_and_tell',
		)
		const trace = await db.transaction((tx) =>
			lowerNamedRowTraced(tx, { workspaceId: ws.id, rowId, cause: 'cancelled' }),
		)
		expect(trace).toMatchObject({ result: 'lowered', from: 'do_and_tell', to: 'check_then_do' })
		expect(await readNamedRowTier(db, { workspaceId: ws.id, agentId: agent.id, rowId })).toBe(
			'check_then_do',
		)
		// The frozen mandates row is untouched.
		expect((await loadMandateRows(db, ws.id))[0]?.tier).toBe('do_and_tell')
		const restored = await db.transaction((tx) =>
			restoreNamedRow(tx, {
				workspaceId: ws.id,
				rowId,
				fromTier: 'do_and_tell',
				toTier: 'check_then_do',
				previousSource: 'person',
				actorId: getTestActorId(),
			}),
		)
		expect(restored).toBe(true)
		expect(await readNamedRowTier(db, { workspaceId: ws.id, agentId: agent.id, rowId })).toBe(
			'do_and_tell',
		)
	})
})
