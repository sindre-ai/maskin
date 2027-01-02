// The result of a new outside workspace's first routine reaches its owner as a chat and a For You
// card, once per run. Nothing is written for any other run, for a workspace past day 14, or while
// the send-to-colleague flag is off.

import { randomUUID } from 'node:crypto'
import {
	conversationParticipants,
	conversations,
	installedLoops,
	marketplaceLoops,
	messages,
	notifications,
	sessionLogs,
} from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetFeatureFlagConfig } from '../../lib/feature-flags'
import {
	FIRST_ROUTINE_RESULT_SOURCE,
	recordFirstRoutineResult,
	sendToColleagueUrl,
} from '../../services/first-routine-result'
import { insertActor, insertSession, insertTrigger, insertWorkspace } from '../factories'
import { db } from './global-setup'

vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: vi.fn(async () => {}) }))

const DAY = 24 * 60 * 60 * 1000
const RESULT = 'Three things moved yesterday. I would chase Nordlys first.'
const resultLine = (text: string, isError = false) =>
	`${JSON.stringify({ type: 'result', subtype: 'success', is_error: isError, result: text })}\n`

async function setup(opts: { ageDays?: number; flagOn?: boolean; log?: string | null } = {}) {
	const owner = await insertActor(db, { type: 'human' })
	const agent = await insertActor(db, { type: 'agent', email: null })
	const ws = await insertWorkspace(db, owner.id, {
		createdAt: new Date(Date.now() - (opts.ageDays ?? 2) * DAY),
		settings: { billing: { plan: 'trial', trial_state: 'awaiting_card' } },
	})
	const [loop] = await db
		.insert(marketplaceLoops)
		.values({ name: 'Flow', slug: `flow-${randomUUID()}`, description: 'd', version: '1.0.0' })
		.returning()
	const [install] = await db
		.insert(installedLoops)
		.values({ workspaceId: ws.id, sourceLoopId: loop?.id as string, installedVersion: '1.0.0' })
		.returning()
	const routine = await insertTrigger(db, ws.id, owner.id, agent.id, {
		type: 'cron',
		name: 'Daily summary',
		config: { expression: '0 9 * * *' },
		metadata: { installed_loop_id: install?.id },
	})
	const session = await insertSession(db, ws.id, agent.id, owner.id, {
		triggerId: routine.id,
		status: 'completed',
		sessionState: 'done',
	})
	const log = opts.log === undefined ? resultLine(RESULT) : opts.log
	if (log)
		await db.insert(sessionLogs).values({ sessionId: session.id, stream: 'stdout', content: log })
	if (opts.flagOn !== false) {
		vi.stubEnv('FF_TESTER_ACTOR_IDS', owner.id)
		vi.stubEnv('FF_TESTER_FEATURES', 'send-to-colleague')
		_resetFeatureFlagConfig()
	}
	return { owner, agent, ws, routine, session }
}

const cardsOf = (wsId: string) =>
	db
		.select()
		.from(notifications)
		.where(and(eq(notifications.workspaceId, wsId), eq(notifications.type, 'needs_input')))

describe('recordFirstRoutineResult (integration)', () => {
	beforeEach(() => {
		vi.stubEnv('APP_URL', 'https://app.example.com')
	})
	afterEach(() => {
		vi.unstubAllEnvs()
		_resetFeatureFlagConfig()
	})

	it('writes the owner a chat with the result and a For You card with the link', async () => {
		const { owner, ws, session } = await setup()
		expect(await recordFirstRoutineResult(db, session.id)).toBe('created')

		const [chat] = await db.select().from(conversations).where(eq(conversations.workspaceId, ws.id))
		expect(chat?.title).toBe('Daily summary')
		const people = await db
			.select({ actorId: conversationParticipants.actorId })
			.from(conversationParticipants)
			.where(eq(conversationParticipants.conversationId, chat?.id as string))
		expect(people.map((p) => p.actorId)).toContain(owner.id)

		const said = await db
			.select({ content: messages.content })
			.from(messages)
			.where(eq(messages.conversationId, chat?.id as string))
			.orderBy(messages.id)
		expect(said[0]?.content).toBe(RESULT)
		const url = sendToColleagueUrl(ws.id, chat?.id as string)
		expect(said.at(-1)?.content).toContain(`[Send this to a colleague](${url})`)
		expect(said.at(-1)?.content).toContain('They join as a viewer and see the whole workspace')

		const [card] = await cardsOf(ws.id)
		expect(card?.targetActorId).toBe(owner.id)
		expect(card?.sessionId).toBe(session.id)
		expect(card?.metadata).toMatchObject({
			kind: 'for_you',
			source: FIRST_ROUTINE_RESULT_SOURCE,
			conversation_id: chat?.id,
		})
		expect(card?.content).toContain(RESULT)
		expect(card?.content).toContain(url)
	})

	it('does nothing the second time for the same run', async () => {
		const { ws, session } = await setup()
		await recordFirstRoutineResult(db, session.id)
		expect(await recordFirstRoutineResult(db, session.id)).toBe('skipped_already_posted')
		expect(await cardsOf(ws.id)).toHaveLength(1)
		expect(
			await db.select().from(conversations).where(eq(conversations.workspaceId, ws.id)),
		).toHaveLength(1)
	})

	it('does nothing while the flag is off', async () => {
		const { ws, session } = await setup({ flagOn: false })
		expect(await recordFirstRoutineResult(db, session.id)).toBe('skipped_flag_off')
		expect(await cardsOf(ws.id)).toHaveLength(0)
		expect(
			await db.select().from(conversations).where(eq(conversations.workspaceId, ws.id)),
		).toHaveLength(0)
	})

	it('does nothing past day 14', async () => {
		const { ws, session } = await setup({ ageDays: 15 })
		expect(await recordFirstRoutineResult(db, session.id)).toBe('skipped_not_first_routine')
		expect(await cardsOf(ws.id)).toHaveLength(0)
	})

	it('does nothing for a run that is not the first routine', async () => {
		const { owner, agent, ws } = await setup()
		const other = await insertTrigger(db, ws.id, owner.id, agent.id, {
			type: 'cron',
			config: { expression: '0 9 * * *' },
		})
		const run = await insertSession(db, ws.id, agent.id, owner.id, {
			triggerId: other.id,
			status: 'completed',
			sessionState: 'done',
		})
		await db
			.insert(sessionLogs)
			.values({ sessionId: run.id, stream: 'stdout', content: resultLine(RESULT) })
		expect(await recordFirstRoutineResult(db, run.id)).toBe('skipped_not_first_routine')
		expect(await cardsOf(ws.id)).toHaveLength(0)
	})

	it('does nothing for a session with no trigger or one that did not complete', async () => {
		const { owner, agent, ws, routine } = await setup()
		const chat = await insertSession(db, ws.id, agent.id, owner.id, {
			status: 'completed',
			sessionState: 'done',
		})
		expect(await recordFirstRoutineResult(db, chat.id)).toBe('skipped_not_first_routine')
		const failed = await insertSession(db, ws.id, agent.id, owner.id, {
			triggerId: routine.id,
			status: 'failed',
			sessionState: 'done',
		})
		expect(await recordFirstRoutineResult(db, failed.id)).toBe('skipped_not_first_routine')
		expect(await cardsOf(ws.id)).toHaveLength(0)
	})

	it('writes nothing for a run that made no result, or only an error', async () => {
		const none = await setup({ log: null })
		expect(await recordFirstRoutineResult(db, none.session.id)).toBe('skipped_no_result')
		const errored = await setup({ log: resultLine('boom', true) })
		expect(await recordFirstRoutineResult(db, errored.session.id)).toBe('skipped_no_result')
		expect(await cardsOf(none.ws.id)).toHaveLength(0)
		expect(
			await db.select().from(conversations).where(eq(conversations.workspaceId, errored.ws.id)),
		).toHaveLength(0)
	})
})
