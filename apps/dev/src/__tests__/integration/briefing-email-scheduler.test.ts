/**
 * Summary email scheduler against real Postgres: the recipient rule (including the two activity
 * row kinds that do not count), the exactly-once claim, the released claim on a failed send, and
 * the skips (no key in production, killswitch). Mail is captured, never sent.
 */
import { createHash, randomUUID } from 'node:crypto'
import {
	events,
	conversationParticipants,
	notificationPreferences,
	workspaceMembers,
} from '@maskin/db/schema'
import { EmailSendError } from '@maskin/email'
import { FOR_YOU_KIND } from '@maskin/shared'
import { eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sendEmail = vi.fn()
const capturePosthogEvent = vi.fn(async (..._args: unknown[]) => {})

vi.mock('@maskin/email', async (importOriginal) => ({
	...(await importOriginal<typeof import('@maskin/email')>()),
	sendEmail: (...args: unknown[]) => sendEmail(...args),
}))
vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: (...args: unknown[]) => capturePosthogEvent(...args),
}))
vi.mock('../../lib/email-stop-link', () => ({
	buildEmailStopUrl: (actorId: string) => `https://maskin.test/email/stop?a=${actorId}`,
}))

import {
	BriefingEmailScheduler,
	emailRecipientRuleSql,
	selectEmailRecipients,
} from '../../services/briefing-email-scheduler'
import { loadDigest } from '../../services/digest-email-data'
import {
	insertActor,
	insertConversation,
	insertNotification,
	insertObject,
	insertWorkspace,
} from '../factories'
import { db } from './global-setup'

const DAY = 24 * 3600_000
// 08:10 UTC: inside the 08:00 UTC window for people with no stored timezone.
const NOW = new Date('2026-03-10T08:10:00Z')
const ENV = { RESEND_API_KEY: 're_test', APP_URL: 'https://maskin.test', NODE_ENV: 'test' }

async function person(opts: { daysOld: number; card?: boolean }) {
	const actor = await insertActor(db, {
		type: 'human',
		createdAt: new Date(NOW.getTime() - opts.daysOld * DAY),
	})
	const actorId = actor.id as string
	const ws = await insertWorkspace(db, actorId, { name: 'Acme' })
	const workspaceId = ws?.id as string
	const agent = await insertActor(db, { type: 'agent', name: 'Researcher' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId, actorId: agent.id as string, role: 'member' })
	if (opts.card !== false) {
		await insertNotification(db, workspaceId, agent.id as string, {
			targetActorId: actorId,
			type: 'needs_input',
			status: 'pending',
			metadata: { kind: FOR_YOU_KIND, rank: 1, headline: 'Approve the launch email' },
		})
	}
	return { actorId, email: actor.email as string, workspaceId }
}

const prefsRow = async (actorId: string) =>
	(
		await db
			.select()
			.from(notificationPreferences)
			.where(eq(notificationPreferences.actorId, actorId))
	)[0]

/** An unread notification for `targetId` about a new object, sent by an agent `hoursAgo` hours before NOW. */
async function unread(
	workspaceId: string,
	targetId: string,
	title: string,
	hoursAgo: number,
	extra: Record<string, unknown> = {},
) {
	const agent = await insertActor(db, { type: 'agent', name: 'Researcher' })
	const o = await insertObject(db, workspaceId, targetId, { title })
	return insertNotification(db, workspaceId, agent.id as string, {
		targetActorId: targetId,
		type: 'good_news',
		title: `Bet succeeded: ${title}`,
		status: 'pending',
		objectId: o?.id,
		createdAt: new Date(NOW.getTime() - hoursAgo * 3600_000),
		...extra,
	})
}

async function activity(
	workspaceId: string,
	actorId: string,
	entityType: string,
	action: string,
	at = new Date(NOW.getTime() - 2 * DAY),
) {
	await db
		.insert(events)
		.values({ workspaceId, actorId, action, entityType, entityId: randomUUID(), createdAt: at })
}

/** The short fingerprint the digest keeps of a card's headline. */
const fingerprintOf = (text: string) => createHash('sha1').update(text).digest('hex').slice(0, 8)

const sentTo = (email: string) => sendEmail.mock.calls.filter(([m]) => m.to === email)

beforeEach(() => {
	sendEmail.mockReset()
	capturePosthogEvent.mockClear()
	sendEmail.mockResolvedValue(true)
})

describe('summary email: who gets it', () => {
	it('a saved "on" gets step 1 once their account is a day old, even with two ticks at once', async () => {
		const p = await person({ daysOld: 1 })
		await db
			.insert(notificationPreferences)
			.values({ actorId: p.actorId, emailDigestEnabled: true })

		await Promise.all([
			new BriefingEmailScheduler(db, ENV).tick(NOW),
			new BriefingEmailScheduler(db, ENV).tick(NOW),
		])

		expect(sentTo(p.email)).toHaveLength(1)
		const mail = sentTo(p.email)[0]?.[0]
		expect(mail.subject).toBe('Acme: 1 new')
		expect(mail.headers['List-Unsubscribe']).toContain('/email/stop')
		expect(mail.text).toContain(`${ENV.APP_URL}/${p.workspaceId}?surface=email`)
		expect(await prefsRow(p.actorId)).toMatchObject({
			emailOnboardingStep: 1,
			emailLastSentOn: '2026-03-10',
		})

		// Later the same day, and a restarted instance: nothing more.
		await new BriefingEmailScheduler(db, ENV).tick(new Date('2026-03-10T09:00:00Z'))
		expect(sentTo(p.email)).toHaveLength(1)
	})

	it('sends nothing on sign-up day, and does not use up the step when there is nothing to say', async () => {
		const fresh = await person({ daysOld: 0 })
		await db
			.insert(notificationPreferences)
			.values({ actorId: fresh.actorId, emailDigestEnabled: true })
		const quiet = await person({ daysOld: 3, card: false })
		await db
			.insert(notificationPreferences)
			.values({ actorId: quiet.actorId, emailDigestEnabled: true })

		await new BriefingEmailScheduler(db, ENV).tick(NOW)

		expect(sentTo(fresh.email)).toHaveLength(0)
		expect(sentTo(quiet.email)).toHaveLength(0)
		expect(await prefsRow(quiet.actorId)).toMatchObject({
			emailOnboardingStep: 0,
			emailLastSentOn: null,
		})
	})

	it('an empty choice (row or no row) with a real action in 30 days starts at step 1 and gets a row', async () => {
		const noRow = await person({ daysOld: 90 })
		await activity(noRow.workspaceId, noRow.actorId, 'object', 'created')
		const emptyRow = await person({ daysOld: 90 })
		await db.insert(notificationPreferences).values({ actorId: emptyRow.actorId })
		await activity(emptyRow.workspaceId, emptyRow.actorId, 'object', 'updated')

		await new BriefingEmailScheduler(db, ENV).tick(NOW)

		for (const p of [noRow, emptyRow]) {
			expect(sentTo(p.email)).toHaveLength(1)
			expect(sentTo(p.email)[0]?.[0].text).toContain('Approve the launch email')
			expect(await prefsRow(p.actorId)).toMatchObject({
				emailDigestEnabled: true,
				emailOnboardingStep: 1,
				emailLastSentOn: '2026-03-10',
			})
		}
		// Same spacing as a new sign-up: step 2 two days later, step 3 four days after that.
		const sends = async (days: number) => {
			await new BriefingEmailScheduler(db, ENV).tick(new Date(NOW.getTime() + days * DAY))
			return sentTo(noRow.email).length
		}
		expect(await sends(1)).toBe(1)
		expect(await sends(2)).toBe(2)
		expect(await sends(5)).toBe(2)
		expect(await sends(6)).toBe(3)
	})

	it('after step 3 it is one mail every day, and none on a day with nothing to say', async () => {
		const p = await person({ daysOld: 30 })
		await db.insert(notificationPreferences).values({
			actorId: p.actorId,
			emailDigestEnabled: true,
			emailOnboardingStep: 3,
			emailLastSentOn: '2026-03-09',
		})

		await new BriefingEmailScheduler(db, ENV).tick(NOW)
		await new BriefingEmailScheduler(db, ENV).tick(new Date(NOW.getTime() + 60_000))
		expect(sentTo(p.email)).toHaveLength(1)
		const text = sentTo(p.email)[0]?.[0].text as string
		expect(text).toContain('New since yesterday')
		expect(text).toContain('Approve the launch email')

		await new BriefingEmailScheduler(db, ENV).tick(new Date(NOW.getTime() + DAY))
		expect(sentTo(p.email)).toHaveLength(2)

		// Card answered: nothing waits, nothing unread, so nothing goes out and the day stays free.
		await db.execute(
			sql`UPDATE notifications SET status = 'resolved' WHERE target_actor_id = ${p.actorId}`,
		)
		await new BriefingEmailScheduler(db, ENV).tick(new Date(NOW.getTime() + 2 * DAY))
		expect(sentTo(p.email)).toHaveLength(2)
		expect(await prefsRow(p.actorId)).toMatchObject({ emailLastSentOn: '2026-03-11' })
	})

	it('with nothing waiting, one mentions line for the last day and no empty block', async () => {
		const p = await person({ daysOld: 30, card: false })
		await db.insert(notificationPreferences).values({
			actorId: p.actorId,
			emailDigestEnabled: true,
			emailOnboardingStep: 3,
			emailLastSentOn: '2026-03-08',
		})
		// Six inside the last 24 hours, one from 3 days ago that no longer counts.
		for (let i = 1; i <= 6; i++) await unread(p.workspaceId, p.actorId, `Report ${i}`, i * 2)
		await unread(p.workspaceId, p.actorId, 'Too old', 72)

		await new BriefingEmailScheduler(db, ENV).tick(NOW)

		const mail = sentTo(p.email)[0]?.[0]
		expect(mail.subject).toBe('Acme: nothing waits on you')
		const text = mail.text as string
		expect(text).toContain('6 mentions')
		expect(text).not.toContain('Too old')
		// Blocks with no data are not there at all, and there is no lesson or next step.
		expect(text).not.toContain('Waiting on you')
		expect(text).not.toContain('New since yesterday')
		expect(text).not.toContain('Next step')
		expect(text).toContain('Open Acme')
	})

	it('with nothing waiting and no mention, finished work in the last 24 hours still sends', async () => {
		const p = await person({ daysOld: 30, card: false })
		await db.insert(notificationPreferences).values({
			actorId: p.actorId,
			emailDigestEnabled: true,
			emailOnboardingStep: 3,
			emailLastSentOn: '2026-03-08',
		})
		// One finding filed 3 hours ago: a Last 24 hours tile above zero.
		await activity(
			p.workspaceId,
			p.actorId,
			'insight',
			'created',
			new Date(NOW.getTime() - 3 * 3_600_000),
		)

		await new BriefingEmailScheduler(db, ENV).tick(NOW)

		const mail = sentTo(p.email)[0]?.[0]
		expect(mail.subject).toBe('Acme: nothing waits on you')
		const text = mail.text as string
		expect(text).toContain('Maskin for Acme')
		expect(text).toContain('1 finding filed')
		expect(text).toContain('Open Acme')
		expect(text).toContain('because something moved in Acme.')
		expect(text).not.toContain('Waiting on you')
		expect(sentTo(p.email)).toHaveLength(1)
	})

	it('the mail event says which role the person has in the workspace', async () => {
		const owner = await person({ daysOld: 30, card: false })
		const memberActor = await insertActor(db, {
			type: 'human',
			createdAt: new Date(NOW.getTime() - 30 * DAY),
		})
		const memberId = memberActor.id as string
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: owner.workspaceId, actorId: memberId, role: 'member' })
		for (const actorId of [owner.actorId, memberId]) {
			await db.insert(notificationPreferences).values({
				actorId,
				emailDigestEnabled: true,
				emailOnboardingStep: 3,
				emailLastSentOn: '2026-03-08',
			})
		}
		for (const actorId of [owner.actorId, memberId]) {
			await unread(owner.workspaceId, actorId, 'Report', 1)
		}

		await new BriefingEmailScheduler(db, ENV).tick(NOW)

		expect(sentTo(owner.email)).toHaveLength(1)
		expect(sentTo(memberActor.email as string)).toHaveLength(1)
		expect(capturePosthogEvent).toHaveBeenCalledWith(
			'email_sent',
			owner.actorId,
			expect.objectContaining({ role: 'owner_admin', actor_type: 'system' }),
		)
		expect(capturePosthogEvent).toHaveBeenCalledWith(
			'email_sent',
			memberId,
			expect.objectContaining({ role: 'member', actor_type: 'system' }),
		)
	})

	it('gets nothing: no action, only left-out rows, action older than 30 days, or switched off', async () => {
		const idle = await person({ daysOld: 90 })
		const botOnly = await person({ daysOld: 90 })
		await activity(botOnly.workspaceId, botOnly.actorId, 'integration', 'created')
		await activity(botOnly.workspaceId, botOnly.actorId, 'notification_preferences', 'created')
		const stale = await person({ daysOld: 90 })
		await activity(
			stale.workspaceId,
			stale.actorId,
			'object',
			'created',
			new Date(NOW.getTime() - 31 * DAY),
		)
		const off = await person({ daysOld: 90 })
		await db
			.insert(notificationPreferences)
			.values({ actorId: off.actorId, emailDigestEnabled: false })
		await activity(off.workspaceId, off.actorId, 'object', 'created')

		await new BriefingEmailScheduler(db, ENV).tick(NOW)

		for (const p of [idle, botOnly, stale, off]) expect(sentTo(p.email)).toHaveLength(0)
		expect(await prefsRow(off.actorId)).toMatchObject({ emailDigestEnabled: false })
	})

	it('the standalone rule query returns the same people as the scheduler reads', async () => {
		const on = await person({ daysOld: 5 })
		await db
			.insert(notificationPreferences)
			.values({ actorId: on.actorId, emailDigestEnabled: true })
		const active = await person({ daysOld: 90 })
		await activity(active.workspaceId, active.actorId, 'object', 'created')
		const idle = await person({ daysOld: 90 })

		const viaScheduler = (await selectEmailRecipients(db, NOW)).map((r) => r.actorId)
		const viaStandalone = (
			(await db.execute(
				sql.raw(
					emailRecipientRuleSql(
						`'${new Date(NOW.getTime() - 30 * DAY).toISOString()}'::timestamptz`,
					),
				),
			)) as unknown as Array<{ actor_id: string }>
		).map((r) => r.actor_id)

		for (const id of [on.actorId, active.actorId]) {
			expect(viaScheduler).toContain(id)
			expect(viaStandalone).toContain(id)
		}
		expect(viaScheduler).not.toContain(idle.actorId)
		expect(viaStandalone).not.toContain(idle.actorId)
	})
})

describe('summary email: claim and skips', () => {
	it('a failed send releases the claim, and the next tick sends', async () => {
		const p = await person({ daysOld: 2 })
		await db
			.insert(notificationPreferences)
			.values({ actorId: p.actorId, emailDigestEnabled: true })
		sendEmail.mockRejectedValueOnce(new EmailSendError('validation_error', 'nope'))

		await new BriefingEmailScheduler(db, ENV).tick(NOW)
		expect(await prefsRow(p.actorId)).toMatchObject({
			emailOnboardingStep: 0,
			emailLastSentOn: null,
		})

		await new BriefingEmailScheduler(db, ENV).tick(new Date(NOW.getTime() + 60_000))
		expect(sentTo(p.email)).toHaveLength(2) // the failed attempt and the real one
		expect(await prefsRow(p.actorId)).toMatchObject({ emailOnboardingStep: 1 })
	})

	it('a failed send for someone with no row leaves no row behind', async () => {
		const p = await person({ daysOld: 90 })
		await activity(p.workspaceId, p.actorId, 'object', 'created')
		sendEmail.mockRejectedValueOnce(new EmailSendError('validation_error', 'nope'))

		await new BriefingEmailScheduler(db, ENV).tick(NOW)
		expect(await prefsRow(p.actorId)).toBeUndefined()
	})

	it('in production without a Resend key it sends nothing and claims nothing', async () => {
		const p = await person({ daysOld: 2 })
		await db
			.insert(notificationPreferences)
			.values({ actorId: p.actorId, emailDigestEnabled: true })

		const sent = await new BriefingEmailScheduler(db, {
			NODE_ENV: 'production',
			APP_URL: 'https://maskin.test',
		}).tick(NOW)

		expect(sent).toBe(0)
		expect(sendEmail).not.toHaveBeenCalled()
		expect(await prefsRow(p.actorId)).toMatchObject({
			emailOnboardingStep: 0,
			emailLastSentOn: null,
		})
	})

	it('FEATURE_BRIEFING_EMAIL=0 sends nothing', async () => {
		const p = await person({ daysOld: 2 })
		await db
			.insert(notificationPreferences)
			.values({ actorId: p.actorId, emailDigestEnabled: true })

		expect(
			await new BriefingEmailScheduler(db, { ...ENV, FEATURE_BRIEFING_EMAIL: '0' }).tick(NOW),
		).toBe(0)
		expect(sendEmail).not.toHaveBeenCalled()
	})

	describe('in production the switch must be exactly 1', () => {
		const PROD = { ...ENV, NODE_ENV: 'production' }
		beforeEach(() => {
			vi.stubEnv('EMAIL_STOP_LINK_SECRET', 'x'.repeat(32))
		})
		afterEach(() => {
			vi.unstubAllEnvs()
		})

		it.each([
			['unset', undefined],
			['empty', ''],
			['0', '0'],
		])('sends nothing when FEATURE_BRIEFING_EMAIL is %s', async (_label, value) => {
			const p = await person({ daysOld: 2 })
			await db
				.insert(notificationPreferences)
				.values({ actorId: p.actorId, emailDigestEnabled: true })
			const env = { ...PROD, FEATURE_BRIEFING_EMAIL: value }

			expect(await new BriefingEmailScheduler(db, env).tick(NOW)).toBe(0)
			expect(sendEmail).not.toHaveBeenCalled()
		})

		it('sends when FEATURE_BRIEFING_EMAIL is 1', async () => {
			const p = await person({ daysOld: 2 })
			await db
				.insert(notificationPreferences)
				.values({ actorId: p.actorId, emailDigestEnabled: true })

			await new BriefingEmailScheduler(db, { ...PROD, FEATURE_BRIEFING_EMAIL: '1' }).tick(NOW)

			expect(sentTo(p.email)).toHaveLength(1)
		})
	})
})

describe('summary email: weekly rhythm', () => {
	const weeklyRow = (
		actorId: string,
		over: Partial<typeof notificationPreferences.$inferInsert> = {},
	) =>
		db.insert(notificationPreferences).values({
			actorId,
			emailDigestEnabled: true,
			emailRhythm: 'weekly',
			emailOnboardingStep: 3,
			...over,
		})

	it('sends one mail when the last send is 6 days back, not at 5, and then not again that week', async () => {
		const p = await person({ daysOld: 40 })
		await weeklyRow(p.actorId, { emailLastSentOn: '2026-03-05' }) // 5 days before NOW

		await new BriefingEmailScheduler(db, ENV).tick(NOW)
		expect(sentTo(p.email)).toHaveLength(0)

		await new BriefingEmailScheduler(db, ENV).tick(new Date(NOW.getTime() + DAY)) // 6 days
		expect(sentTo(p.email)).toHaveLength(1)
		expect(await prefsRow(p.actorId)).toMatchObject({ emailLastSentOn: '2026-03-11' })

		for (let d = 2; d <= 6; d++) {
			await new BriefingEmailScheduler(db, ENV).tick(new Date(NOW.getTime() + d * DAY))
		}
		expect(sentTo(p.email)).toHaveLength(1)
		await new BriefingEmailScheduler(db, ENV).tick(new Date(NOW.getTime() + 7 * DAY))
		expect(sentTo(p.email)).toHaveLength(2)
	})

	it('an empty week sends nothing and does not use up the week', async () => {
		const p = await person({ daysOld: 40, card: false })
		await weeklyRow(p.actorId, { emailLastSentOn: '2026-03-03' }) // 7 days back, nothing to say

		await new BriefingEmailScheduler(db, ENV).tick(NOW)
		expect(sentTo(p.email)).toHaveLength(0)
		expect(await prefsRow(p.actorId)).toMatchObject({ emailLastSentOn: '2026-03-03' })

		// Something now waits: the very next tick sends, no further wait.
		const agent = await insertActor(db, { type: 'agent', name: 'Researcher' })
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: p.workspaceId, actorId: agent.id as string, role: 'member' })
		await insertNotification(db, p.workspaceId, agent.id as string, {
			targetActorId: p.actorId,
			type: 'needs_input',
			status: 'pending',
			metadata: { kind: FOR_YOU_KIND, rank: 1, headline: 'Approve the launch email' },
		})
		await new BriefingEmailScheduler(db, ENV).tick(new Date(NOW.getTime() + DAY))
		expect(sentTo(p.email)).toHaveLength(1)
	})

	it('an empty rhythm means daily', async () => {
		const p = await person({ daysOld: 40 })
		await db.insert(notificationPreferences).values({
			actorId: p.actorId,
			emailDigestEnabled: true,
			emailOnboardingStep: 3,
			emailLastSentOn: '2026-03-09', // yesterday
		})
		await new BriefingEmailScheduler(db, ENV).tick(NOW)
		expect(sentTo(p.email)).toHaveLength(1)
	})

	it('a weekly mail looks back over the week and the first three mails keep their spacing', async () => {
		const p = await person({ daysOld: 20 })
		await db.insert(notificationPreferences).values({
			actorId: p.actorId,
			emailDigestEnabled: true,
			emailRhythm: 'weekly',
		})
		await unread(p.workspaceId, p.actorId, 'Report from 5 days ago', 5 * 24)

		const days = [0, 6, 12]
		for (const d of days) {
			await new BriefingEmailScheduler(db, ENV).tick(new Date(NOW.getTime() + d * DAY))
		}
		// Not one a day: 5 days after the first, nothing.
		await new BriefingEmailScheduler(db, ENV).tick(new Date(NOW.getTime() + 15 * DAY))

		const texts = sentTo(p.email).map(([m]) => m.text as string)
		expect(texts).toHaveLength(3)
		// The first weekly mail reaches back 7 days, past the daily 24 hours, so it counts the mention.
		expect(texts[0]).toContain('1 mention')
		expect(texts[1]).not.toContain('mention')
		expect(await prefsRow(p.actorId)).toMatchObject({ emailOnboardingStep: 3 })
	})
})

describe('digest: what the mail lists', () => {
	const load = (
		actorId: string,
		opts: { muted?: string[]; lookbackMs?: number; lastHeaded?: Record<string, string> } = {},
	) =>
		loadDigest(db, {
			actorId,
			mutedWorkspaceIds: opts.muted ?? [],
			now: NOW,
			lookbackMs: opts.lookbackMs ?? DAY,
			lastHeaded: opts.lastHeaded,
		})

	/** A chat with `actorId` in it where an agent asked a question (or left a plain reply). */
	async function chat(
		p: { actorId: string; workspaceId: string },
		rows: Array<{ type: 'needs_input' | 'good_news'; status: string; at?: Date }>,
		opts: { title?: string; chief?: boolean } = {},
	) {
		const agent = await insertActor(db, {
			type: 'agent',
			name: opts.chief ? 'Chief of Staff' : 'Strategist',
		})
		if (opts.chief) {
			await db
				.insert(workspaceMembers)
				.values({ workspaceId: p.workspaceId, actorId: agent.id as string, role: 'member' })
		}
		const conversation = await insertConversation(
			db,
			p.workspaceId,
			opts.chief ? (agent.id as string) : p.actorId,
			{ title: opts.title ?? 'Strategist has a question' },
		)
		const conversationId = conversation?.id as string
		await db.insert(conversationParticipants).values({ conversationId, actorId: p.actorId })
		for (const r of rows) {
			await insertNotification(db, p.workspaceId, agent.id as string, {
				targetActorId: p.actorId,
				type: r.type,
				status: r.status,
				title: 'Strategist has a question',
				content: 'A SECRET MESSAGE BODY',
				createdAt: r.at ?? new Date(NOW.getTime() - 3600_000),
				metadata:
					r.type === 'needs_input'
						? { push_category: 'needs_you', conversation_id: conversationId, message_id: 7 }
						: {
								push_category: 'conversation',
								push_only: true,
								conversation_id: conversationId,
								message_id: 8,
							},
			})
		}
		return conversationId
	}

	/** More For You cards in the person's workspace, ranks 2 and up, created `hoursAgo` hours before NOW. */
	async function cards(
		p: { actorId: string; workspaceId: string },
		count: number,
		hoursAgo: number,
		extra: Record<string, unknown> = {},
	) {
		const agent = await insertActor(db, { type: 'agent', name: 'Strategist' })
		const rows = []
		for (let i = 2; i < 2 + count; i++) {
			rows.push(
				await insertNotification(db, p.workspaceId, agent.id as string, {
					targetActorId: p.actorId,
					type: 'needs_input',
					status: 'pending',
					createdAt: new Date(NOW.getTime() - hoursAgo * 3600_000),
					metadata: { kind: FOR_YOU_KIND, rank: i, headline: `Card ${i}`, ...extra },
				}),
			)
		}
		return rows
	}

	it('counts cards and chat questions, and a chat row is its stored title, never message text', async () => {
		const p = await person({ daysOld: 30 }) // one For You card
		const conversationId = await chat(p, [{ type: 'needs_input', status: 'pending' }], {
			title: 'Approve the supplier list?',
		})

		const digest = await load(p.actorId)
		expect(digest.waitingCount).toBe(2)
		const section = digest.sections[0]
		const chatRow = [...(section?.fresh ?? []), ...(section?.waiting ?? [])].find(
			(q) => q.kind === 'chat',
		)
		expect(chatRow).toMatchObject({
			title: 'Approve the supplier list?',
			askedBy: 'Strategist',
			path: `/${p.workspaceId}/chats/${conversationId}`,
			answers: [],
		})
		// No message text, ever.
		expect(JSON.stringify(digest)).not.toContain('SECRET')

		await db.execute(
			sql`UPDATE notifications SET status = 'resolved' WHERE metadata->>'conversation_id' = ${conversationId}`,
		)
		expect((await load(p.actorId)).waitingCount).toBe(1)
	})

	it('a chat with the generic title, or a title holding an address, link or 5 digits, reads as waiting for a reply', async () => {
		const p = await person({ daysOld: 30, card: false })
		await chat(p, [{ type: 'needs_input', status: 'pending' }], {
			title: 'Strategist has a question',
		})
		await chat(p, [{ type: 'needs_input', status: 'pending' }], {
			title: 'Reply to jacob@example.com',
		})
		await chat(p, [{ type: 'needs_input', status: 'pending' }], { title: 'Invoice 123456 paid?' })

		const s = (await load(p.actorId)).sections[0]
		// All three are new: two fill the new rows, the third falls to waiting.
		const rows = [...(s?.fresh ?? []), ...(s?.waiting ?? [])]
		expect(rows).toHaveLength(3)
		for (const r of rows) {
			expect(r.title).toBe('Strategist is waiting for your reply')
			expect(r.askedBy).toBeUndefined()
		}
		expect(s?.total).toBe(3)
	})

	it('Getting started holds up to 2 waiting chats the Chief of Staff started, in the first 3 weeks', async () => {
		const p = await person({ daysOld: 30, card: false })
		await db.execute(
			sql`UPDATE workspace_members SET joined_at = ${new Date(NOW.getTime() - 5 * DAY).toISOString()} WHERE actor_id = ${p.actorId} AND workspace_id = ${p.workspaceId}`,
		)
		const older = await chat(
			p,
			[{ type: 'needs_input', status: 'pending', at: new Date(NOW.getTime() - 3 * DAY) }],
			{ title: 'Which tool should we connect first?', chief: true },
		)
		const newer = await chat(
			p,
			[{ type: 'needs_input', status: 'pending', at: new Date(NOW.getTime() - 2 * DAY) }],
			{ title: 'What job should we hand over first?', chief: true },
		)
		await chat(
			p,
			[{ type: 'needs_input', status: 'pending', at: new Date(NOW.getTime() - 1 * DAY) }],
			{ title: 'Is your customer list right?', chief: true },
		)
		// Someone else's chat is not part of Getting started.
		await chat(p, [{ type: 'needs_input', status: 'pending' }], { title: 'Approve the plan?' })

		const digest = await load(p.actorId)
		const s = digest.sections[0]
		expect(s?.gettingStarted.map((q) => q.title)).toEqual([
			'Is your customer list right?',
			'What job should we hand over first?',
		])
		expect(s?.gettingStarted.map((q) => q.path)).toContain(`/${p.workspaceId}/chats/${newer}`)
		expect(s?.gettingStarted.map((q) => q.path)).not.toContain(`/${p.workspaceId}/chats/${older}`)
		// The third Chief of Staff chat falls to the usual rows, nothing is counted twice.
		const named = [...(s?.fresh ?? []), ...(s?.waiting ?? [])].map((q) => q.title)
		expect(named).toContain('Approve the plan?')
		expect(digest.waitingCount).toBe(4)
		expect((s?.gettingStarted.length ?? 0) + named.length + (s?.more ?? 0)).toBe(4)
	})

	it('Getting started is empty after the first 3 weeks, and the chats sit in the usual rows', async () => {
		const p = await person({ daysOld: 60, card: false })
		await db.execute(
			sql`UPDATE workspace_members SET joined_at = ${new Date(NOW.getTime() - 22 * DAY).toISOString()} WHERE actor_id = ${p.actorId} AND workspace_id = ${p.workspaceId}`,
		)
		await chat(p, [{ type: 'needs_input', status: 'pending' }], {
			title: 'Which tool should we connect first?',
			chief: true,
		})

		const s = (await load(p.actorId)).sections[0]
		expect(s?.gettingStarted).toEqual([])
		expect([...(s?.fresh ?? []), ...(s?.waiting ?? [])].map((q) => q.title)).toEqual([
			'Which tool should we connect first?',
		])
	})

	it('leaves out and does not count a card or chat question older than 14 days', async () => {
		const p = await person({ daysOld: 40 })
		await cards(p, 2, 15 * 24) // 15 days old
		await chat(p, [
			{ type: 'needs_input', status: 'pending', at: new Date(NOW.getTime() - 15 * DAY) },
		])
		await chat(p, [
			{ type: 'needs_input', status: 'pending', at: new Date(NOW.getTime() - 13 * DAY) },
		])

		const digest = await load(p.actorId)
		// The first card, and the chat from 13 days ago.
		expect(digest.waitingCount).toBe(2)
		expect(digest.sections[0]?.total).toBe(2)
	})

	it('names two new and two waiting questions, and the link counts the rest', async () => {
		const p = await person({ daysOld: 30, card: false })
		await cards(p, 3, 5 * 24) // three old: ranks 2, 3, 4
		const fresh = await cards(p, 3, 2) // three new: ranks 2, 3, 4 again (a second agent's cards)
		expect(fresh).toHaveLength(3)

		const digest = await load(p.actorId)
		const s = digest.sections[0]
		expect(digest.waitingCount).toBe(6)
		expect(s?.fresh).toHaveLength(2)
		expect(s?.freshCount).toBe(3)
		expect(s?.waiting).toHaveLength(2)
		// 6 questions, 4 named, so 2 more waiting after the tap.
		expect(s?.more).toBe(2)
		expect(digest.freshCount).toBe(3)
	})

	it('a card that headed the last mail and says the same is one "same as yesterday" line', async () => {
		const p = await person({ daysOld: 30, card: false })
		const [a, b, c] = await cards(p, 3, 4 * 24)
		const headed = {
			[`n:${a?.id}`]: fingerprintOf('Card 2'),
			// Card 3 changed its words since: it is shown in full again.
			[`n:${b?.id}`]: fingerprintOf('A different headline'),
		}

		const s = (await load(p.actorId, { lastHeaded: headed })).sections[0]
		expect(s?.same).toHaveLength(1)
		expect(s?.same[0]).toMatchObject({ title: 'Card 2', days: 4 })
		expect(s?.waiting.map((q) => q.title)).toEqual(['Card 3', 'Card 4'])
		expect(c).toBeDefined()
	})

	it('a marked card is the security card, and its words are never in the digest', async () => {
		const p = await person({ daysOld: 30, card: false })
		await cards(p, 1, 3 * 24, { security: true, headline: 'Rotate the leaked admin password' })
		await cards(p, 1, 3 * 24)

		const digest = await load(p.actorId)
		expect(digest.securityCount).toBe(1)
		expect(digest.sections[0]?.securityCount).toBe(1)
		const named = JSON.stringify(digest.sections[0])
		expect(named).not.toContain('leaked admin password')
		expect(digest.sections[0]?.waiting).toHaveLength(1)
	})

	it('takes the card own answers for the button only when there are 1 to 3 of 4 words or fewer', async () => {
		const p = await person({ daysOld: 30, card: false })
		const agent = await insertActor(db, { type: 'agent', name: 'Strategist' })
		const o = await insertObject(db, p.workspaceId, p.actorId, { title: 'Ship it' })
		await db.insert(events).values({
			workspaceId: p.workspaceId,
			actorId: agent.id as string,
			action: 'commented',
			entityType: 'object',
			entityId: o?.id as string,
			data: {
				content: 'Ship the launch email?',
				mentions: [p.actorId],
				decision: {
					title: 'Ship the launch email?',
					summary: 'Draft is ready.',
					options: [
						{ label: 'Send all 9', recommended: true, consequences: ['Goes out now', 'No undo'] },
						{ label: 'Read them first', consequences: ['Nothing is sent', 'Costs a day'] },
					],
				},
			},
		})

		// Decision cards only look back 14 days from the database clock, so the row keeps its own time.
		const card = (await load(p.actorId)).sections[0]?.fresh[0]
		expect(card?.answers).toEqual([
			{ id: 'send_all_9', label: 'Send all 9' },
			{ id: 'read_them_first', label: 'Read them first' },
		])
	})

	it('one mentions line: same sender, text and minute count once, tool names are plain words', async () => {
		const p = await person({ daysOld: 30, card: false })
		const agent = await insertActor(db, { type: 'agent', name: 'Researcher' })
		const o = await insertObject(db, p.workspaceId, p.actorId, { title: 'Calendar' })
		const at = new Date(NOW.getTime() - 3600_000)
		for (let i = 0; i < 2; i++) {
			await insertNotification(db, p.workspaceId, agent.id as string, {
				targetActorId: p.actorId,
				type: 'needs_input',
				status: 'pending',
				title: 'Approve google-calendar__update_event',
				objectId: o?.id,
				createdAt: at,
			})
		}
		await unread(p.workspaceId, p.actorId, 'Something else', 2)
		// Opened, caused by the person, older than the window, and for someone else.
		await unread(p.workspaceId, p.actorId, 'Opened', 1, { status: 'seen' })
		await unread(p.workspaceId, p.actorId, 'Mine', 1, { sourceActorId: p.actorId })
		await unread(p.workspaceId, p.actorId, 'Too old', 30)

		const digest = await load(p.actorId)
		expect(digest.sections[0]?.mentions).toEqual({
			approvals: [{ what: 'calendar changes', count: 1 }],
			other: 1,
		})
		expect(JSON.stringify(digest)).not.toContain('google-calendar__update_event')
	})

	it('a flow banner and a chat reply are not mentions, and muted workspaces keep their questions', async () => {
		const p = await person({ daysOld: 30 }) // a For You card
		const flow = await insertObject(db, p.workspaceId, p.actorId, { type: 'loop', title: 'Digest' })
		const agent = await insertActor(db, { type: 'agent', name: 'Researcher' })
		await insertNotification(db, p.workspaceId, agent.id as string, {
			targetActorId: p.actorId,
			type: 'good_news',
			status: 'seen',
			title: 'Digest',
			objectId: flow?.id,
			createdAt: new Date(NOW.getTime() - 2 * 3600_000),
			metadata: { push_category: 'flow_activity', push_only: true, kind: 'flow_activity' },
		})
		await chat(p, [{ type: 'good_news', status: 'seen' }])
		await unread(p.workspaceId, p.actorId, 'A mention', 2)

		const plain = await load(p.actorId)
		expect(plain.mentionsCount).toBe(1)
		const muted = await load(p.actorId, { muted: [p.workspaceId] })
		expect(muted.waitingCount).toBe(plain.waitingCount)
		expect(muted.mentionsCount).toBe(0)
	})

	it('a weekly person looks back seven days', async () => {
		const p = await person({ daysOld: 30, card: false })
		await unread(p.workspaceId, p.actorId, 'Five days old', 5 * 24)
		expect((await load(p.actorId)).mentionsCount).toBe(0)
		expect((await load(p.actorId, { lookbackMs: 7 * DAY })).mentionsCount).toBe(1)
	})

	it('two workspaces: one section each, security first, two cards at most each', async () => {
		const p = await person({ daysOld: 30 })
		await cards(p, 3, 5 * 24)
		const second = await insertWorkspace(db, p.actorId, { name: 'Second' })
		const agent = await insertActor(db, { type: 'agent', name: 'Strategist' })
		await insertNotification(db, second?.id as string, agent.id as string, {
			targetActorId: p.actorId,
			type: 'needs_input',
			status: 'pending',
			metadata: { kind: FOR_YOU_KIND, rank: 1, headline: 'Hidden', security: true },
		})

		const digest = await load(p.actorId)
		expect(digest.sections.map((s) => s.workspaceName)).toEqual(['Second', 'Acme'])
		const acme = digest.sections[1]
		expect((acme?.fresh.length ?? 0) + (acme?.waiting.length ?? 0)).toBeLessThanOrEqual(2)
		expect(digest.sections[0]?.securityCount).toBe(1)
	})
})

describe('digest: subject and send rules', () => {
	const prefs = async (actorId: string) =>
		db.insert(notificationPreferences).values({
			actorId,
			emailDigestEnabled: true,
			emailOnboardingStep: 3,
			emailLastSentOn: '2026-03-09',
		})

	it('writes the subject for new, waiting-only, and nothing-waits days', async () => {
		const fresh = await person({ daysOld: 30 }) // one card, created just now: new
		const old = await person({ daysOld: 30, card: false })
		const agent = await insertActor(db, { type: 'agent', name: 'Strategist' })
		for (let i = 1; i <= 2; i++) {
			await insertNotification(db, old.workspaceId, agent.id as string, {
				targetActorId: old.actorId,
				type: 'needs_input',
				status: 'pending',
				createdAt: new Date(NOW.getTime() - 3 * DAY),
				metadata: { kind: FOR_YOU_KIND, rank: i, headline: `Old ${i}` },
			})
		}
		const moved = await person({ daysOld: 30, card: false })
		await unread(moved.workspaceId, moved.actorId, 'One', 2)
		for (const p of [fresh, old, moved]) await prefs(p.actorId)

		await new BriefingEmailScheduler(db, ENV).tick(NOW)

		expect(sentTo(fresh.email)[0]?.[0].subject).toBe('Acme: 1 new')
		expect(sentTo(old.email)[0]?.[0].subject).toBe('Acme: 2 questions wait on you')
		expect(sentTo(moved.email)[0]?.[0].subject).toBe('Acme: nothing waits on you')
		const mail = sentTo(old.email)[0]?.[0]
		expect(mail.text).toContain('Waiting on you')
		expect(mail.text).not.toContain('New since yesterday')
		expect(mail.text).toContain('surface=email&block=waiting')
		expect(mail.text).toContain('You get this at 08:00 because questions wait on you in Acme.')
		expect(capturePosthogEvent).toHaveBeenCalledWith(
			'email_sent',
			old.actorId,
			expect.objectContaining({
				kind: 'digest',
				actor_type: 'system',
				needs_you_count: 2,
				new_count: 0,
				mentions_count: 0,
				workspaces_count: 1,
			}),
		)
	})

	it('remembers what headed the mail, and a quiet day sends nothing and uses up nothing', async () => {
		const p = await person({ daysOld: 30, card: false })
		const agent = await insertActor(db, { type: 'agent', name: 'Strategist' })
		const row = await insertNotification(db, p.workspaceId, agent.id as string, {
			targetActorId: p.actorId,
			type: 'needs_input',
			status: 'pending',
			createdAt: new Date(NOW.getTime() - 3 * DAY),
			metadata: { kind: FOR_YOU_KIND, rank: 1, headline: 'Old one' },
		})
		await prefs(p.actorId)
		await new BriefingEmailScheduler(db, ENV).tick(NOW)
		expect(sentTo(p.email)).toHaveLength(1)
		const stored = (await prefsRow(p.actorId))?.lifecycleSent as Record<string, string>
		expect(JSON.parse(stored.digest_headed as string)).toEqual({
			[`n:${row?.id}`]: fingerprintOf('Old one'),
		})

		const quiet = await person({ daysOld: 30, card: false })
		await prefs(quiet.actorId)
		await new BriefingEmailScheduler(db, ENV).tick(NOW)
		expect(sentTo(quiet.email)).toHaveLength(0)
		expect(await prefsRow(quiet.actorId)).toMatchObject({ emailLastSentOn: '2026-03-09' })
	})
})
