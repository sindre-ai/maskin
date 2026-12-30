/**
 * The "Last 24 hours" and "Goals" blocks of the daily mail against real Postgres: counts come from
 * the events of the window only, per agent, across the person's workspaces, and a person sees only
 * their own targets with the chip rules applied.
 */
import { randomUUID } from 'node:crypto'
import { events } from '@maskin/db/schema'
import { describe, expect, it } from 'vitest'
import { loadBriefingBlocks } from '../../services/briefing-blocks-data'
import { insertActor, insertObject, insertWorkspace } from '../factories'
import { db } from './global-setup'

const DAY = 24 * 3600_000
const NOW = new Date('2026-12-24T08:00:00Z')
const SINCE = new Date(NOW.getTime() - DAY)
const inside = new Date(NOW.getTime() - 3 * 3600_000)
const outside = new Date(NOW.getTime() - 30 * 3600_000)

async function setup() {
	const person = await insertActor(db, { type: 'human' })
	const personId = person.id as string
	const ws = await insertWorkspace(db, personId)
	const workspaceId = ws?.id as string
	const agent = await insertActor(db, { type: 'agent', name: 'Prospector' })
	return { personId, workspaceId, agentId: agent.id as string }
}

async function moved(
	workspaceId: string,
	actorId: string,
	taskId: string,
	to: string,
	at = inside,
) {
	await db.insert(events).values({
		workspaceId,
		actorId,
		action: 'status_changed',
		entityType: 'task',
		entityId: taskId,
		data: { changes: [{ field: 'status', old: 'in_progress', new: to }] },
		createdAt: at,
	})
}

describe('briefing blocks: last 24 hours', () => {
	it('counts only the window, names the agent, and leaves out what is not a number', async () => {
		const { personId, workspaceId, agentId } = await setup()
		const t = async (status: string) =>
			(await insertObject(db, workspaceId, agentId, { type: 'task', status })).id as string
		const done1 = await t('done')
		const done2 = await t('done')
		const review = await t('in_review')
		const old = await t('done')
		await moved(workspaceId, agentId, done1, 'done')
		await moved(workspaceId, agentId, done2, 'done')
		await moved(workspaceId, agentId, review, 'in_review')
		await moved(workspaceId, agentId, old, 'done', outside)
		for (const [type, at] of [
			['insight', inside],
			['insight', inside],
			['insight', outside],
			['contact', inside],
		] as const) {
			await db.insert(events).values({
				workspaceId,
				actorId: agentId,
				action: 'created',
				entityType: type,
				entityId: randomUUID(),
				createdAt: at,
			})
		}

		const { lastDay } = await loadBriefingBlocks(db, {
			actorId: personId,
			workspaceIds: [workspaceId],
			now: NOW,
			since: SINCE,
		})
		expect(lastDay?.tiles).toEqual({
			tasksDone: 2,
			inReview: 1,
			findingsFiled: 2,
			contactsAdded: 1,
		})
		expect(lastDay?.touched).toMatchObject({ done: 2, inReview: 1 })
		expect(lastDay?.agents).toEqual([{ name: 'Prospector', finished: 2 }])
	})

	it('is null for a workspace with no activity and for no workspaces', async () => {
		const { personId, workspaceId } = await setup()
		const quiet = await loadBriefingBlocks(db, {
			actorId: personId,
			workspaceIds: [workspaceId],
			now: NOW,
			since: SINCE,
		})
		expect(quiet).toEqual({ lastDay: null, goals: [] })
		const none = await loadBriefingBlocks(db, {
			actorId: personId,
			workspaceIds: [],
			now: NOW,
			since: SINCE,
		})
		expect(none).toEqual({ lastDay: null, goals: [] })
	})
})

describe('briefing blocks: goals', () => {
	it('lists only the person own targets, at risk first, at most three, with the chip rules', async () => {
		const { personId, workspaceId, agentId } = await setup()
		const other = await insertActor(db, { type: 'human' })
		const target = (title: string, driver: string, metadata: Record<string, unknown>, extra = {}) =>
			insertObject(db, workspaceId, agentId, {
				type: 'target',
				status: 'open',
				title,
				driver,
				metadata,
				...extra,
			})
		const soon = new Date(NOW.getTime() + 7 * DAY).toISOString()
		const later = new Date(NOW.getTime() + 90 * DAY).toISOString()
		const fresh = new Date(NOW.getTime() - 3600_000)
		const stale = new Date(NOW.getTime() - 5 * DAY)
		await target(
			'Inbound leads',
			personId,
			{ actual: 0, target: 5, deadline: soon },
			{ updatedAt: stale },
		)
		await target(
			'Municipalities reached',
			personId,
			{ actual: 44, target: 67, deadline: later },
			{ updatedAt: stale },
		)
		await target('Reply rate', personId, { actual: 3, target: 10 }, { updatedAt: fresh })
		await target('Pipeline', personId, { actual: 1, target: 4 }, { updatedAt: fresh })
		await target('Someone else', other.id as string, { actual: 0, target: 5, deadline: soon })
		await target('Counted live', personId, {
			actual: 1,
			target: 4,
			source: 'query:{"type":"contact"}',
		})
		await target('Dropped', personId, { actual: 0, target: 5 }, { status: 'dropped' })
		await target(
			'Already hit',
			personId,
			{ actual: 5, target: 5 },
			{ status: 'hit', updatedAt: stale },
		)
		await target('Missed', personId, { actual: 1, target: 5, deadline: soon }, { status: 'missed' })
		await target('No number', personId, { target: 5 })

		const { goals } = await loadBriefingBlocks(db, {
			actorId: personId,
			workspaceIds: [workspaceId],
			now: NOW,
			since: SINCE,
		})
		expect(goals.map((g) => [g.title, g.state])).toEqual([
			['Inbound leads', 'at_risk'],
			['Municipalities reached', 'stalled'],
			['Pipeline', 'on_track'],
		])
		expect(goals[1]).toMatchObject({ actual: 44, target: 67, percent: 66 })
	})
})
