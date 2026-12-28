import { randomUUID } from 'node:crypto'
import { loadCapabilityGrants } from '@mandat/api'
import {
	events,
	actors,
	agentGrants,
	capabilityGrants,
	integrations,
	workspaceMembers,
	workspaces,
} from '@maskin/db/schema'
import { GATE_DECISION_ACTION } from '@maskin/shared'
import { eq } from 'drizzle-orm'
import { insertKeychainGrants, upsertAgentGrant } from '../../lib/integrations/agent-grants'
import { seedToolGrants } from '../../lib/integrations/tool-use-seed'
import { decideAction } from '../../lib/mandates/decide'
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
import { loadMandateRows, loadOldMandateRows, setMandateRow } from '../../lib/mandates/rows'
import { insertActor, insertWorkspace } from '../factories'
import { describeAction } from '../lib/mandates/helpers'
import { db, getTestActorId } from './global-setup'

/** One stored gate decision at Full, in the shape the replay reads, with the old gate's own answer. */
async function seedDecision(
	workspaceId: string,
	agentId: string,
	rows: Parameters<typeof decideAction>[1],
	call: { amount?: number | null } = {},
) {
	const description = describeAction({ agentId, amount: call.amount ?? null })
	const decision = decideAction(description, rows, 'full')
	await db.insert(events).values({
		workspaceId,
		actorId: agentId,
		action: GATE_DECISION_ACTION,
		entityType: 'object',
		entityId: randomUUID(),
		data: {
			description,
			inputs: decision.inputs,
			outcome: decision.outcome,
			cause: decision.cause,
			policy: { rowId: decision.inputs.rowId, rule: decision.cause.source, tier: null },
			wording: { text: 'Test.' },
		} as never,
	})
}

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
	await db.insert(agentGrants).values({
		workspaceId: ws.id,
		integrationId: gmail.id,
		actorId: agent.id,
		access: 'read_write',
	})
	return { human, ws, agent, gmail }
}

describe('the move into grants', () => {
	it('is refused while the gate does not read grants, and allowed once it does', async () => {
		expect(GATE_READS_GRANTS).toBe(true)
		const { ws } = await setup()
		await expect(
			applyWorkspaceMove(db, { workspaceId: ws.id, gateReadsGrants: false }),
		).rejects.toBeInstanceOf(MoveRefused)
		expect(await loadCapabilityGrants(db, ws.id)).toEqual([])
		expect(await isWorkspaceMoved(db, ws.id)).toBe(false)
		// With the switch as shipped (on), the same workspace moves.
		await expect(applyWorkspaceMove(db, { workspaceId: ws.id })).resolves.toMatchObject({
			status: 'moved',
		})
		expect(await isWorkspaceMoved(db, ws.id)).toBe(true)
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
		// Real decisions, so the replay has something to compare: a test with none would pass empty.
		const rows = await loadMandateRows(db, ws.id)
		await seedDecision(ws.id, agent.id, rows)
		await seedDecision(ws.id, agent.id, rows, { amount: 500 })
		const report = await buildMoveReport(db, { workspaceId: ws.id })
		expect(report.replay.total).toBe(2)
		expect(report.replay.replayed).toBe(2)
		expect(report.replay.same + report.replay.tighter.length).toBe(2)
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
		// The old rows stay as the record.
		expect(await loadOldMandateRows(db, ws.id)).toHaveLength(1)
		const again = await applyWorkspaceMove(db, { workspaceId: ws.id, gateReadsGrants: true })
		expect(again).toEqual({ status: 'already_moved', written: 0 })
		expect(
			await db.select().from(capabilityGrants).where(eq(capabilityGrants.workspaceId, ws.id)),
		).toHaveLength(grants.length)
	})

	it('copies hold_until_digest from the old rule row to its grant, so a held send still waits for the digest', async () => {
		const { ws, agent } = await setup()
		const held = await setMandateRow(db, {
			workspaceId: ws.id,
			actorId: getTestActorId(),
			agentId: agent.id,
			kind: 'email',
			audience: null,
			initiator: null,
			tier: 'do_and_tell',
			holdUntilDigest: true,
		})
		const plain = await setMandateRow(db, {
			workspaceId: ws.id,
			actorId: getTestActorId(),
			agentId: agent.id,
			kind: 'email',
			audience: 'warm_contact',
			initiator: null,
			tier: 'do_and_tell',
		})
		// The loader reads the column into the row input.
		const loaded = await loadMandateRows(db, ws.id)
		expect(loaded.find((r) => r.id === held)?.holdUntilDigest).toBe(true)
		expect(loaded.find((r) => r.id === plain)?.holdUntilDigest).toBe(false)

		await applyWorkspaceMove(db, { workspaceId: ws.id, gateReadsGrants: true })
		const stored = await db
			.select()
			.from(capabilityGrants)
			.where(eq(capabilityGrants.workspaceId, ws.id))
		expect(stored.find((g) => g.id === held)?.holdUntilDigest).toBe(true)
		expect(stored.find((g) => g.id === plain)?.holdUntilDigest).toBe(false)
		// Only a row can ask for the hold: a level or an object write never does.
		expect(stored.filter((g) => !g.narrows).every((g) => !g.holdUntilDigest)).toBe(true)
	})

	it('copies the action types from the old rule row to its grant, and leaves a row with no list at null', async () => {
		const { ws, agent } = await setup()
		const listed = await setMandateRow(db, {
			workspaceId: ws.id,
			actorId: getTestActorId(),
			agentId: agent.id,
			kind: 'email',
			audience: null,
			initiator: null,
			tier: 'do_and_tell',
			actionTypes: ['send', 'delete'],
		})
		const plain = await setMandateRow(db, {
			workspaceId: ws.id,
			actorId: getTestActorId(),
			agentId: agent.id,
			kind: 'email',
			audience: 'warm_contact',
			initiator: null,
			tier: 'do_and_tell',
		})
		const loaded = await loadMandateRows(db, ws.id)
		expect(loaded.find((r) => r.id === listed)?.actionTypes).toEqual(['send', 'delete'])

		await applyWorkspaceMove(db, { workspaceId: ws.id, gateReadsGrants: true })
		const stored = await db
			.select()
			.from(capabilityGrants)
			.where(eq(capabilityGrants.workspaceId, ws.id))
		expect(stored.find((g) => g.id === listed)?.actionTypes).toEqual(['send', 'delete'])
		expect(stored.find((g) => g.id === plain)?.actionTypes).toBeNull()
		// Only a row can carry a list: a level, a lift or an object write never does.
		expect(stored.filter((g) => !g.narrows).every((g) => g.actionTypes === null)).toBe(true)
	})

	it('refuses a workspace that already has grants', async () => {
		const { ws, agent } = await setup()
		await db.insert(capabilityGrants).values({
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
		// The frozen mandates row is untouched, and the rules the gate reads follow the grant.
		expect((await loadOldMandateRows(db, ws.id))[0]?.tier).toBe('do_and_tell')
		expect((await loadMandateRows(db, ws.id)).find((r) => r.id === rowId)?.tier).toBe(
			'check_then_do',
		)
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

	it('keeps the link to the old row when a cancel lowers a grant, so a second send still finds it', async () => {
		const { ws, agent } = await setup()
		const rowId = randomUUID()
		await applyWorkspaceMove(db, { workspaceId: ws.id, gateReadsGrants: true })
		const [inserted] = await db
			.insert(capabilityGrants)
			.values({
				workspaceId: ws.id,
				agentId: agent.id,
				capability: 'email',
				rung: 'do_and_tell',
				narrows: true,
				source: 'person',
				cause: `Moved from mandates:${rowId}`,
				setAt: new Date(),
			})
			.returning({ id: capabilityGrants.id })
		const lower = (cause: string) =>
			db.transaction((tx) => lowerNamedRowTraced(tx, { workspaceId: ws.id, rowId, cause }))
		expect(await lower('cancelled')).toMatchObject({ from: 'do_and_tell', to: 'check_then_do' })
		// Before the fix the first cancel overwrote the cause, and this found nothing.
		expect(await lower('cancelled (wrong content)')).toMatchObject({
			result: 'lowered',
			from: 'check_then_do',
			to: 'ask',
		})
		const restored = await db.transaction((tx) =>
			restoreNamedRow(tx, {
				workspaceId: ws.id,
				rowId,
				fromTier: 'check_then_do',
				toTier: 'ask',
				previousSource: 'person',
				actorId: getTestActorId(),
			}),
		)
		expect(restored).toBe(true)
		const [grant] = await db
			.select({ cause: capabilityGrants.cause })
			.from(capabilityGrants)
			.where(eq(capabilityGrants.id, inserted?.id ?? ''))
		expect(grant?.cause ?? '').toContain(`mandates:${rowId}`)
	})

	describe('the old tables stay read-only on every writer after the move', () => {
		it('writes a new keychain grant as a grant, no old row, and leaves other workspaces alone', async () => {
			const moved = await setup()
			const open = await setup()
			await applyWorkspaceMove(db, { workspaceId: moved.ws.id, gateReadsGrants: true })
			const newKey = async (w: Awaited<ReturnType<typeof setup>>) => {
				const [key] = await db
					.insert(integrations)
					.values({
						workspaceId: w.ws.id,
						provider: 'custom',
						providerMode: 'byo_apikey',
						displayName: `key-${randomUUID()}`,
						status: 'active',
						credentials: 'x',
						createdBy: w.human,
					})
					.returning()
				if (!key) throw new Error('key was not inserted')
				await insertKeychainGrants(db, {
					workspaceId: w.ws.id,
					integrationId: key.id,
					actorIds: [w.agent.id],
					createdBy: w.human,
				})
				return key
			}
			const movedKey = await newKey(moved)
			const openKey = await newKey(open)
			const grants = await loadCapabilityGrants(db, moved.ws.id)
			expect(
				grants.filter(
					(g) => g.capability === `credential:${movedKey.id}` && g.agentId === moved.agent.id,
				),
			).toMatchObject([{ rung: 'do', narrows: false, source: 'person' }])
			expect(
				await db.select().from(agentGrants).where(eq(agentGrants.integrationId, movedKey.id)),
			).toHaveLength(0)
			// A workspace that has not moved keeps writing the old row.
			expect(
				await db.select().from(agentGrants).where(eq(agentGrants.integrationId, openKey.id)),
			).toHaveLength(1)
		})

		it('refuses a new tool server migration and any one-agent grant write', async () => {
			const { ws, agent, gmail, human } = await setup()
			await applyWorkspaceMove(db, { workspaceId: ws.id, gateReadsGrants: true })
			await expect(
				db.transaction((tx) =>
					upsertAgentGrant(tx, {
						workspaceId: ws.id,
						integrationId: gmail.id,
						actorId: agent.id,
						access: 'read',
						createdBy: human,
					}),
				),
			).rejects.toMatchObject({ status: 409 })
			const [row] = await db.select().from(agentGrants).where(eq(agentGrants.actorId, agent.id))
			expect(row?.access).toBe('read_write')
		})

		it('refuses the tool-use seed for a moved workspace named by id, and writes no old rows', async () => {
			const { ws, agent, gmail } = await setup()
			await db.delete(agentGrants).where(eq(agentGrants.actorId, agent.id))
			await db
				.update(integrations)
				.set({ defaultAgentAccess: 'read' })
				.where(eq(integrations.id, gmail.id))
			await db
				.update(actors)
				.set({ tools: { mcpServers: { gmail: {} } } })
				.where(eq(actors.id, agent.id))
			await applyWorkspaceMove(db, { workspaceId: ws.id, gateReadsGrants: true })
			await expect(
				seedToolGrants(db, { workspaceId: ws.id, eventUsage: { [agent.id]: ['gmail'] } }),
			).rejects.toBeInstanceOf(OldTablesReadOnly)
			const rows = await db.select().from(agentGrants).where(eq(agentGrants.actorId, agent.id))
			expect(rows).toHaveLength(0)
		})
	})
})
