// The mail to the billing owner when a workspace uses up its plan (task "Email when a workspace
// uses up its plan"). Off unless the workspace has the plan-limit-email flag; once per workspace
// and billing period, kept across restarts by a plan_limit_emails row.

import { actors, planLimitEmails, sessions, workspaceMembers, workspaces } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetFeatureFlagConfig } from '../../lib/feature-flags'
import { notifyPlanLimitReached, resetPlanLimitEmailForTest } from '../../services/plan-limit-email'
import { ensureWorkspaceMember, insertActor, insertSession, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

const { sendEmailMock, capNoticeMock } = vi.hoisted(() => ({
	capNoticeMock: vi.fn(async (_p: { workspaceId: string; plan: string }) => {}),
	sendEmailMock: vi.fn(
		async (_p: { to: string; subject: string; text: string; html: string }) => true,
	),
}))

const PERIOD_END = Date.UTC(2026, 11, 3)
const NEXT_PERIOD_END = Date.UTC(2027, 0, 3)

describe('notifyPlanLimitReached', () => {
	let workspaceId: string
	let ownerId: string
	let previousFeatures: string | undefined
	let previousTeam: string | undefined

	const rows = () =>
		db.select().from(planLimitEmails).where(eq(planLimitEmails.workspaceId, workspaceId))
	const notify = (
		over: Partial<{
			plan: string
			periodEnd: number | null
			personStarted: boolean
			triggerStarted: boolean
		}> = {},
	) =>
		notifyPlanLimitReached(
			{ db, workspaceId, plan: 'pro', periodEnd: PERIOD_END, personStarted: true, ...over },
			{ env: { NODE_ENV: 'test' }, send: sendEmailMock, trackSent: capNoticeMock },
		)

	function setFlag(on: boolean, extra = '') {
		process.env.FF_WORKSPACE_FEATURES = on ? `${workspaceId}:plan-limit-email${extra}` : ''
		_resetFeatureFlagConfig()
	}
	const withAskFlag = () => setFlag(true, `,${workspaceId}:ask-billing-owner`)

	beforeEach(async () => {
		sendEmailMock.mockClear()
		capNoticeMock.mockClear()
		sendEmailMock.mockResolvedValue(true)
		resetPlanLimitEmailForTest()
		previousFeatures = process.env.FF_WORKSPACE_FEATURES
		previousTeam = process.env.POSTHOG_TEAM_WORKSPACE_ID
		ownerId = getTestActorId()
		workspaceId = (await insertWorkspace(db, ownerId, { name: 'Acme' })).id
		setFlag(true)
	})

	afterEach(() => {
		if (previousFeatures === undefined) Reflect.deleteProperty(process.env, 'FF_WORKSPACE_FEATURES')
		else process.env.FF_WORKSPACE_FEATURES = previousFeatures
		if (previousTeam === undefined) Reflect.deleteProperty(process.env, 'POSTHOG_TEAM_WORKSPACE_ID')
		else process.env.POSTHOG_TEAM_WORKSPACE_ID = previousTeam
		_resetFeatureFlagConfig()
	})

	it('sends one mail to the billing owner and a second refusal in the period sends none', async () => {
		await notify()
		await notify()

		expect(sendEmailMock).toHaveBeenCalledTimes(1)
		expect(await rows()).toHaveLength(1)
		expect(sendEmailMock.mock.calls[0]?.[0].subject).toBe(
			'Your Maskin plan is used up for this month',
		)
	})

	it('sends nothing for a background-run refusal on an over-limit trial, and stores nothing', async () => {
		await notify({ plan: 'trial', personStarted: false })
		await notifyPlanLimitReached(
			{ db, workspaceId, plan: 'trial', periodEnd: PERIOD_END },
			{ env: { NODE_ENV: 'test' }, send: sendEmailMock, trackSent: capNoticeMock },
		)

		expect(sendEmailMock).not.toHaveBeenCalled()
		expect(await rows()).toHaveLength(0)
	})

	it('still sends for a person-started refusal after background refusals used the same period', async () => {
		await notify({ plan: 'trial', personStarted: false })
		await notify({ plan: 'trial', personStarted: true })

		expect(sendEmailMock).toHaveBeenCalledTimes(1)
		expect(sendEmailMock.mock.calls[0]?.[0].subject).toBe('Your Maskin trial usage is used up')
		expect(await rows()).toHaveLength(1)
	})

	it('sends nothing, and stores nothing, with the flag off', async () => {
		setFlag(false)

		await notify()

		expect(sendEmailMock).not.toHaveBeenCalled()
		expect(await rows()).toHaveLength(0)
	})

	it('does not send twice after a restart, because the claim is stored', async () => {
		await notify()
		resetPlanLimitEmailForTest()
		await notify()

		expect(sendEmailMock).toHaveBeenCalledTimes(1)
	})

	it('sends again in the next billing period', async () => {
		await notify()
		await notify({ periodEnd: NEXT_PERIOD_END })

		expect(sendEmailMock).toHaveBeenCalledTimes(2)
		expect(await rows()).toHaveLength(2)
	})

	it('sends nothing when the period end is unknown', async () => {
		await notify({ periodEnd: null })

		expect(sendEmailMock).not.toHaveBeenCalled()
		expect(await rows()).toHaveLength(0)
	})

	it('sends the trial wording for a trial workspace', async () => {
		await notify({ plan: 'trial' })

		expect(sendEmailMock.mock.calls[0]?.[0].subject).toBe('Your Maskin trial usage is used up')
	})

	it('skips the internal workspace', async () => {
		process.env.POSTHOG_TEAM_WORKSPACE_ID = workspaceId

		await notify()

		expect(sendEmailMock).not.toHaveBeenCalled()
		expect(await rows()).toHaveLength(0)
	})

	it('sends to the billing owner when that is not the workspace owner', async () => {
		const payer = await insertActor(db, { email: 'payer@test.com' })
		await ensureWorkspaceMember(db, workspaceId, payer.id)
		await db
			.update(workspaces)
			.set({ billingOwnerId: payer.id })
			.where(eq(workspaces.id, workspaceId))

		await notify()

		expect(sendEmailMock).toHaveBeenCalledTimes(1)
		expect(sendEmailMock.mock.calls[0]?.[0].to).toBe('payer@test.com')
	})

	it('with the ask flag off, mails only the billing owner even when an admin exists', async () => {
		const admin = await insertActor(db, { email: 'admin@test.com' })
		await db.insert(workspaceMembers).values({ workspaceId, actorId: admin.id, role: 'admin' })

		await notify()

		expect(sendEmailMock).toHaveBeenCalledTimes(1)
	})

	it('with the ask flag on, also mails the billing owner, the owner and every admin, once per address', async () => {
		withAskFlag()
		const payer = await insertActor(db, { email: 'payer@test.com' })
		await ensureWorkspaceMember(db, workspaceId, payer.id)
		await db
			.update(workspaces)
			.set({ billingOwnerId: payer.id })
			.where(eq(workspaces.id, workspaceId))
		const admin = await insertActor(db, { email: 'admin@test.com' })
		await db.insert(workspaceMembers).values({ workspaceId, actorId: admin.id, role: 'admin' })
		// Same address as the admin: one mail only.
		const twin = await insertActor(db, { email: 'ADMIN@test.com' })
		await db.insert(workspaceMembers).values({ workspaceId, actorId: twin.id, role: 'admin' })
		const member = await insertActor(db, { email: 'member@test.com' })
		await ensureWorkspaceMember(db, workspaceId, member.id)
		const [owner] = await db
			.select({ email: actors.email })
			.from(actors)
			.where(eq(actors.id, ownerId))

		await notify()

		const to = sendEmailMock.mock.calls.map((c) => c[0].to.toLowerCase())
		expect(to[0]).toBe('payer@test.com')
		expect(to).toContain('admin@test.com')
		expect(to).toContain(owner?.email?.toLowerCase())
		expect(to).not.toContain('member@test.com')
		expect(new Set(to).size).toBe(to.length)
		expect(to).toHaveLength(3)
		expect(await rows()).toHaveLength(1)
	})

	it('falls back to the workspace owners when there is no billing owner', async () => {
		await db.update(workspaces).set({ billingOwnerId: null }).where(eq(workspaces.id, workspaceId))
		const [owner] = await db
			.select({ email: actors.email })
			.from(actors)
			.where(eq(actors.id, ownerId))

		await notify()

		expect(sendEmailMock).toHaveBeenCalledTimes(1)
		expect(sendEmailMock.mock.calls[0]?.[0].to).toBe(owner?.email)
	})

	it('releases the claim when the send fails, so the next refusal can try again', async () => {
		sendEmailMock.mockRejectedValueOnce(new Error('provider down'))

		await notify()
		expect(await rows()).toHaveLength(0)

		await notify()
		expect(sendEmailMock).toHaveBeenCalledTimes(2)
		expect(await rows()).toHaveLength(1)
	})

	it('refuses a second row for the same workspace, period and kind', async () => {
		await notify()

		await expect(
			db.insert(planLimitEmails).values({
				workspaceId,
				periodEnd: new Date(PERIOD_END),
				kind: 'plan_used_up',
			}),
		).rejects.toThrow()
	})

	describe('a refused scheduled or event-started run', () => {
		// A person started a session in the workspace this many days ago.
		async function personSession(daysAgo: number) {
			const row = await insertSession(db, workspaceId, ownerId, ownerId, {
				config: { start_reason: 'person' },
			})
			await db
				.update(sessions)
				.set({ createdAt: new Date(Date.now() - daysAgo * 24 * 60 * 60_000) })
				.where(eq(sessions.id, row.id))
		}
		const background = (over: Parameters<typeof notify>[0] = {}) =>
			notify({ personStarted: false, triggerStarted: true, ...over })

		it('mails once with the paused wording when a person was active in the last 14 days', async () => {
			await personSession(3)

			await background()
			await background()

			expect(sendEmailMock).toHaveBeenCalledTimes(1)
			expect(sendEmailMock.mock.calls[0]?.[0].subject).toBe(
				'Your Maskin automations are paused until your plan renews',
			)
			expect(await rows()).toHaveLength(1)
			expect(capNoticeMock).toHaveBeenCalledTimes(1)
			expect(capNoticeMock).toHaveBeenCalledWith({ workspaceId, plan: 'pro' })
		})

		it('uses the trial wording on a trial', async () => {
			await personSession(1)

			await background({ plan: 'trial' })

			expect(sendEmailMock.mock.calls[0]?.[0].subject).toBe('Your Maskin automations are paused')
		})

		it('mails nothing in a dormant workspace, and stores nothing', async () => {
			await personSession(20)

			await background()

			expect(sendEmailMock).not.toHaveBeenCalled()
			expect(await rows()).toHaveLength(0)
			expect(capNoticeMock).not.toHaveBeenCalled()
		})

		it('mails nothing when only an agent started sessions', async () => {
			await insertSession(db, workspaceId, ownerId, ownerId, {
				config: { start_reason: 'trigger_cron' },
			})

			await background()

			expect(sendEmailMock).not.toHaveBeenCalled()
		})

		it('mails nothing when the same period was already mailed', async () => {
			await personSession(2)
			await notify()
			resetPlanLimitEmailForTest()

			await background()

			expect(sendEmailMock).toHaveBeenCalledTimes(1)
		})

		it('mails nothing with the flag off', async () => {
			await personSession(2)
			setFlag(false)

			await background()

			expect(sendEmailMock).not.toHaveBeenCalled()
			expect(await rows()).toHaveLength(0)
		})

		it('does not use up the slot a later person-started refusal needs, even when dormant', async () => {
			await background()
			await notify({ personStarted: true })

			expect(sendEmailMock).toHaveBeenCalledTimes(1)
			expect(sendEmailMock.mock.calls[0]?.[0].subject).toBe(
				'Your Maskin plan is used up for this month',
			)
		})

		it('does not query again for a repeated refusal in a dormant workspace', async () => {
			await background()
			await personSession(1)

			// Still remembered as dormant, so no new query and no mail until the recheck time.
			await background()

			expect(sendEmailMock).not.toHaveBeenCalled()
		})

		it('keeps a person-started refusal exactly as before', async () => {
			await notify({ personStarted: true })

			expect(sendEmailMock).toHaveBeenCalledTimes(1)
			expect(sendEmailMock.mock.calls[0]?.[0].subject).toBe(
				'Your Maskin plan is used up for this month',
			)
			expect(capNoticeMock).toHaveBeenCalledTimes(1)
		})
	})
})
