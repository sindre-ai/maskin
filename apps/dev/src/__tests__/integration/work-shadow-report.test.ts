import { triggers, workItems } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { buildShadowReport, formatShadowReport } from '../../services/work-shadow-report'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertTrigger,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

// The shadow report on a seeded workspace with known duplicates: the numbers must match what was
// written, and enforce must be refused exactly when a cron loses fires or a job would be dropped.

describe('work shadow report (Integration)', () => {
	let workspaceId: string
	let human: string
	let agent: string
	let task: string
	let seq = 0

	async function item(over: {
		cause: string
		triggerId?: string | null
		state?: string
		coalescedInto?: string | null
		mode?: string
		createdAt?: Date
	}) {
		seq += 1
		const [row] = await db
			.insert(workItems)
			.values({
				workspaceId,
				objectId: task,
				assigneeActorId: agent,
				cause: over.cause,
				triggerId: over.triggerId ?? null,
				dedupKey: `k:${seq}`,
				claimKey: `${agent}:${task}`,
				mode: over.mode ?? 'shadow',
				state: over.state ?? 'running',
				coalescedInto: over.coalescedInto ?? null,
				...(over.createdAt ? { createdAt: over.createdAt } : {}),
			})
			.returning({ id: workItems.id })
		return row.id
	}

	beforeEach(async () => {
		human = getTestActorId()
		workspaceId = (await insertWorkspace(db, human)).id
		agent = (await insertActor(db, { type: 'agent' })).id
		await ensureWorkspaceMember(db, workspaceId, agent)
		task = (await insertObject(db, workspaceId, human, { type: 'task', title: 'one' })).id
	})

	it('is empty and allows enforce when nothing would have coalesced', async () => {
		await item({ cause: 'manual' })
		const report = await buildShadowReport(db, workspaceId)
		expect(report.rows).toEqual([])
		expect(report.enforceBlockers).toEqual([])
		expect(formatShadowReport(report)).toContain('Enforce: allowed.')
	})

	it('counts a cron whose fires merge into one follow-up and refuses enforce', async () => {
		const cron = await insertTrigger(db, workspaceId, human, agent, {
			name: 'Hourly sweep',
			type: 'cron',
		})
		const holder = await item({ cause: 'trigger_cron', triggerId: cron.id })
		for (let i = 0; i < 3; i++) {
			await item({
				cause: 'trigger_cron',
				triggerId: cron.id,
				state: 'coalesced',
				coalescedInto: holder,
			})
		}

		const report = await buildShadowReport(db, workspaceId)
		expect(report.rows).toHaveLength(1)
		expect(report.rows[0]).toMatchObject({
			kind: 'cron',
			triggerName: 'Hourly sweep',
			wouldCoalesce: 3,
			followUps: 1,
			wouldDrop: 0,
		})
		expect(report.enforceBlockers).toHaveLength(1)
		expect(report.enforceBlockers[0]).toContain('Hourly sweep')
	})

	it('allows enforce when every cron fire lands on its own holder', async () => {
		const cron = await insertTrigger(db, workspaceId, human, agent, { name: 'Daily', type: 'cron' })
		for (let i = 0; i < 2; i++) {
			const holder = await item({ cause: 'trigger_cron', triggerId: cron.id })
			await item({
				cause: 'trigger_cron',
				triggerId: cron.id,
				state: 'coalesced',
				coalescedInto: holder,
			})
		}
		const report = await buildShadowReport(db, workspaceId)
		expect(report.rows[0]).toMatchObject({ kind: 'cron', wouldCoalesce: 2, followUps: 2 })
		expect(report.enforceBlockers).toEqual([])
	})

	it('flags two different jobs for one agent as a would-drop row, and clears it with dedup scope', async () => {
		const review = await insertTrigger(db, workspaceId, human, agent, {
			name: 'Review it',
			type: 'event',
		})
		const triage = await insertTrigger(db, workspaceId, human, agent, {
			name: 'Triage it',
			type: 'event',
		})
		const holder = await item({ cause: 'trigger_event', triggerId: review.id })
		await item({
			cause: 'trigger_event',
			triggerId: triage.id,
			state: 'coalesced',
			coalescedInto: holder,
		})
		// The same job twice is a plain coalesce, not a drop.
		await item({
			cause: 'trigger_event',
			triggerId: review.id,
			state: 'coalesced',
			coalescedInto: holder,
		})

		const before = await buildShadowReport(db, workspaceId)
		const cross = before.rows.find((r) => r.triggerId === triage.id)
		expect(cross).toMatchObject({
			kind: 'trigger_pair',
			triggerName: 'Triage it',
			holderTriggerName: 'Review it',
			wouldCoalesce: 1,
			wouldDrop: 1,
		})
		expect(before.rows.find((r) => r.triggerId === review.id)).toMatchObject({
			wouldCoalesce: 1,
			wouldDrop: 0,
		})
		expect(before.enforceBlockers).toHaveLength(1)

		await db.update(triggers).set({ dedupScope: 'trigger' }).where(eq(triggers.id, triage.id))
		const after = await buildShadowReport(db, workspaceId)
		expect(after.rows.find((r) => r.triggerId === triage.id)?.wouldDrop).toBe(0)
		expect(after.enforceBlockers).toEqual([])
	})

	it('counts a start with no known live item as its own follow-up', async () => {
		const cron = await insertTrigger(db, workspaceId, human, agent, {
			name: 'Unlinked',
			type: 'cron',
		})
		await item({ cause: 'trigger_cron', triggerId: cron.id, state: 'coalesced' })
		await item({ cause: 'trigger_cron', triggerId: cron.id, state: 'coalesced' })
		const report = await buildShadowReport(db, workspaceId)
		expect(report.rows[0]).toMatchObject({ wouldCoalesce: 2, followUps: 2, unlinked: 2 })
	})

	it('reads only shadow items inside the window and only this workspace', async () => {
		const cron = await insertTrigger(db, workspaceId, human, agent, {
			name: 'Window',
			type: 'cron',
		})
		await item({ cause: 'trigger_cron', triggerId: cron.id, state: 'coalesced', mode: 'enforce' })
		await item({
			cause: 'trigger_cron',
			triggerId: cron.id,
			state: 'coalesced',
			createdAt: new Date(Date.now() - 30 * 86_400_000),
		})
		await item({ cause: 'trigger_cron', triggerId: cron.id, state: 'coalesced' })
		const report = await buildShadowReport(db, workspaceId)
		expect(report.rows[0]?.wouldCoalesce).toBe(1)

		const otherWorkspace = (await insertWorkspace(db, human)).id
		expect((await buildShadowReport(db, otherWorkspace)).rows).toEqual([])
	})

	it('groups starts with no trigger by cause and never blocks on them', async () => {
		const holder = await item({ cause: 'mention' })
		await item({ cause: 'mention', state: 'coalesced', coalescedInto: holder })
		await item({ cause: 'mention', state: 'coalesced', coalescedInto: holder })
		const report = await buildShadowReport(db, workspaceId)
		expect(report.rows).toEqual([
			expect.objectContaining({ kind: 'other', cause: 'mention', wouldCoalesce: 2, followUps: 1 }),
		])
		expect(report.enforceBlockers).toEqual([])
	})
})
