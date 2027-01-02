// The first flow of a new outside workspace keeps running for 14 days: past the sign-up card step
// and past the idle skip, inside a 4 dollar ceiling. A workspace past day 14, a paid or team
// workspace and any other trigger keep both rules.

import { randomUUID } from 'node:crypto'
import {
	events,
	installedLoops,
	marketplaceLoops,
	sessions,
	workspaceMembers,
} from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetTeamMemberForTesting, configureTeamMember } from '../../lib/analytics/team-member'
import {
	FIRST_ROUTINE_CEILING_CENTS,
	firstRoutineSkipsCardStep,
	readFirstRoutineWindow,
} from '../../lib/first-routine-window'
import { TrialNotStartedError, checkPlanCap } from '../../lib/llm-routing'
import type { WorkspaceSettings } from '../../lib/types'
import { insertActor, insertSession, insertTrigger, insertWorkspace } from '../factories'
import { db } from './global-setup'
import { newQueueRunner } from './queue-helpers'

const { startSessionMock } = vi.hoisted(() => ({
	startSessionMock: vi.fn(
		async (_input: { triggerId?: string }) =>
			({ sessionId: '', state: 'queued', createdAt: new Date() }) as const,
	),
}))

vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: vi.fn(async () => {}) }))
vi.mock('../../services/session-lifecycle', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/session-lifecycle')>()),
	startSession: startSessionMock,
}))

const DAY = 24 * 60 * 60 * 1000
const awaitingCard = { billing: { plan: 'trial', trial_state: 'awaiting_card' } }

async function setup(opts: { ageDays?: number; settings?: Record<string, unknown> } = {}) {
	const human = await insertActor(db, { type: 'human' })
	const agent = await insertActor(db, { type: 'agent', email: null })
	const ws = await insertWorkspace(db, human.id, {
		createdAt: new Date(Date.now() - (opts.ageDays ?? 2) * DAY),
		settings: opts.settings ?? awaitingCard,
	})
	const [loop] = await db
		.insert(marketplaceLoops)
		.values({ name: 'Flow', slug: `flow-${randomUUID()}`, description: 'd', version: '1.0.0' })
		.returning()
	const [install] = await db
		.insert(installedLoops)
		.values({
			workspaceId: ws.id,
			sourceLoopId: loop?.id as string,
			installedVersion: '1.0.0',
		})
		.returning()
	const routine = await insertTrigger(db, ws.id, human.id, agent.id, {
		type: 'cron',
		config: { expression: '0 9 * * *', skip_when_idle: true },
		createdAt: new Date(Date.now() - 60 * 60_000),
		metadata: { installed_loop_id: install?.id },
	})
	return { human, agent, ws, routine, install }
}

async function spend(
	wsId: string,
	agentId: string,
	humanId: string,
	triggerId: string,
	usd: string,
) {
	const session = await insertSession(db, wsId, agentId, humanId, { triggerId })
	await db.update(sessions).set({ totalCostUsd: usd }).where(eq(sessions.id, session.id))
}

describe('readFirstRoutineWindow (integration)', () => {
	it('is open on day 2 and again on day 8', async () => {
		const day2 = await setup({ ageDays: 2 })
		expect(
			await readFirstRoutineWindow(db, { workspaceId: day2.ws.id, triggerId: day2.routine.id }),
		).toBe('open')
		const day8 = await setup({ ageDays: 8 })
		expect(
			await readFirstRoutineWindow(db, { workspaceId: day8.ws.id, triggerId: day8.routine.id }),
		).toBe('open')
	})

	it('is closed after 14 days', async () => {
		const { ws, routine } = await setup({ ageDays: 15 })
		expect(await readFirstRoutineWindow(db, { workspaceId: ws.id, triggerId: routine.id })).toBe(
			'closed',
		)
	})

	it('is closed for a paid workspace', async () => {
		const { ws, routine } = await setup({ settings: { billing: { plan: 'pro' } } })
		expect(await readFirstRoutineWindow(db, { workspaceId: ws.id, triggerId: routine.id })).toBe(
			'closed',
		)
	})

	it('is closed for a trigger that is not part of the first installed flow', async () => {
		const { human, agent, ws } = await setup()
		const other = await insertTrigger(db, ws.id, human.id, agent.id, {
			type: 'cron',
			config: { expression: '0 9 * * *', skip_when_idle: true },
		})
		expect(await readFirstRoutineWindow(db, { workspaceId: ws.id, triggerId: other.id })).toBe(
			'closed',
		)
	})

	it('is closed for a workspace on the internal list', async () => {
		const { ws, routine } = await setup()
		vi.stubEnv('POSTHOG_INTERNAL_WORKSPACE_IDS', ws.id)
		try {
			expect(await readFirstRoutineWindow(db, { workspaceId: ws.id, triggerId: routine.id })).toBe(
				'closed',
			)
		} finally {
			vi.unstubAllEnvs()
		}
	})

	describe('a team workspace', () => {
		afterEach(() => {
			vi.unstubAllEnvs()
			__resetTeamMemberForTesting()
		})

		it('is closed when a member belongs to our own team', async () => {
			const { ws, routine } = await setup()
			const teamHuman = await insertActor(db, { type: 'human' })
			const team = await insertWorkspace(db, teamHuman.id)
			// The member list of the customer workspace includes someone on the team.
			await db.insert(workspaceMembers).values({
				workspaceId: ws.id,
				actorId: teamHuman.id,
				role: 'member',
			})
			vi.stubEnv('POSTHOG_TEAM_WORKSPACE_ID', team.id)
			configureTeamMember(db)
			expect(await readFirstRoutineWindow(db, { workspaceId: ws.id, triggerId: routine.id })).toBe(
				'closed',
			)
		})
	})

	it('stops at the 4 dollar ceiling', async () => {
		const { human, agent, ws, routine } = await setup()
		await spend(ws.id, agent.id, human.id, routine.id, '3.50')
		expect(await readFirstRoutineWindow(db, { workspaceId: ws.id, triggerId: routine.id })).toBe(
			'open',
		)
		await spend(ws.id, agent.id, human.id, routine.id, '0.50')
		expect(await readFirstRoutineWindow(db, { workspaceId: ws.id, triggerId: routine.id })).toBe(
			'ceiling_reached',
		)
	})
})

describe('the card step (integration)', () => {
	it('lets a first-flow run through while the workspace waits for a card, and no other', async () => {
		const { human, agent, ws, routine } = await setup()
		const other = await insertTrigger(db, ws.id, human.id, agent.id, { type: 'cron' })
		const wsSettings = awaitingCard as unknown as WorkspaceSettings

		const open = await firstRoutineSkipsCardStep(db, {
			workspaceId: ws.id,
			wsSettings,
			triggerId: routine.id,
		})
		expect(open).toBe(true)
		await expect(
			checkPlanCap({
				db,
				workspaceId: ws.id,
				wsSettings,
				enterprise: false,
				firstRoutineWindowOpen: open,
			}),
		).resolves.toBeUndefined()

		for (const triggerId of [other.id, null]) {
			const closed = await firstRoutineSkipsCardStep(db, {
				workspaceId: ws.id,
				wsSettings,
				triggerId,
			})
			expect(closed).toBe(false)
			await expect(
				checkPlanCap({
					db,
					workspaceId: ws.id,
					wsSettings,
					enterprise: false,
					firstRoutineWindowOpen: closed,
				}),
			).rejects.toBeInstanceOf(TrialNotStartedError)
		}
	})

	it('still stops a workspace past day 14', async () => {
		const { ws, routine } = await setup({ ageDays: 15 })
		const wsSettings = awaitingCard as unknown as WorkspaceSettings
		const open = await firstRoutineSkipsCardStep(db, {
			workspaceId: ws.id,
			wsSettings,
			triggerId: routine.id,
		})
		await expect(
			checkPlanCap({
				db,
				workspaceId: ws.id,
				wsSettings,
				enterprise: false,
				firstRoutineWindowOpen: open,
			}),
		).rejects.toBeInstanceOf(TrialNotStartedError)
	})

	it('does not read the database for a workspace that is not waiting for a card', async () => {
		const { ws, routine } = await setup({
			settings: { billing: { plan: 'trial', trial_state: 'started' } },
		})
		const started = {
			billing: { plan: 'trial', trial_state: 'started' },
		} as unknown as WorkspaceSettings
		expect(
			await firstRoutineSkipsCardStep(db, {
				workspaceId: ws.id,
				wsSettings: started,
				triggerId: routine.id,
			}),
		).toBe(false)
	})
})

describe('the idle skip on the fire path (integration)', () => {
	type FireCron = (trigger: unknown, tick: Date) => Promise<void>
	const fire = (trigger: unknown) => {
		const { runner } = newQueueRunner()
		return (runner as unknown as { fireCronTrigger: FireCron }).fireCronTrigger(trigger, new Date())
	}
	const skips = (triggerId: string) =>
		db
			.select()
			.from(events)
			.where(and(eq(events.entityId, triggerId), eq(events.action, 'trigger_skipped')))

	beforeEach(() => startSessionMock.mockClear())

	it('runs the first flow with nobody around, on day 2', async () => {
		const { routine } = await setup({ ageDays: 2 })
		await fire(routine)
		expect(startSessionMock).toHaveBeenCalledTimes(1)
		expect(startSessionMock.mock.calls[0]?.[0].triggerId).toBe(routine.id)
	})

	it('skips as idle past day 14, as before', async () => {
		const { routine } = await setup({ ageDays: 15 })
		await fire(routine)
		expect(startSessionMock).not.toHaveBeenCalled()
		expect((await skips(routine.id))[0]?.data).toMatchObject({ reason: 'idle' })
	})

	it('skips as idle for another trigger in the same workspace', async () => {
		const { human, agent, ws } = await setup()
		const other = await insertTrigger(db, ws.id, human.id, agent.id, {
			type: 'cron',
			config: { expression: '0 9 * * *', skip_when_idle: true },
			createdAt: new Date(Date.now() - 60 * 60_000),
		})
		await fire(other)
		expect(startSessionMock).not.toHaveBeenCalled()
		expect((await skips(other.id))[0]?.data).toMatchObject({ reason: 'idle' })
	})

	it('stops and records why once the ceiling is reached', async () => {
		const { human, agent, ws, routine } = await setup()
		await spend(ws.id, agent.id, human.id, routine.id, String(FIRST_ROUTINE_CEILING_CENTS / 100))
		await fire(routine)
		expect(startSessionMock).not.toHaveBeenCalled()
		expect((await skips(routine.id))[0]?.data).toMatchObject({
			reason: 'first_routine_ceiling',
			ceiling_usd_cents: FIRST_ROUTINE_CEILING_CENTS,
		})
	})
})
