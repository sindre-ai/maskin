/**
 * plan-limit-email.ts — the mail to the billing owner when a workspace uses up its plan.
 *
 * Sent once per workspace and billing period, the first time a start is refused or a running
 * session is stopped at 100% (the two places that already call trackPlanLimitReached). That event
 * is analytics only and remembers in memory; this is a separate call beside it.
 *
 * Two kinds of start count. A refusal or stop a person started (config.start_reason 'person': a
 * chat turn or a manual run) always counts. A refusal of a scheduled or event-started run (cron or
 * event trigger) counts only when a person started a session in this workspace in the last 14 days
 * (BACKGROUND_ACTIVE_DAYS): a dormant trial is refused again every hour and must never mail its
 * owner. That check is one query, run after the flag and in-memory checks, so a repeated refusal
 * costs none. The mail for it says the automations are paused. Any other start sends nothing, and
 * the default is no.
 *
 * Off unless the workspace has the plan-limit-email flag. The flag is checked first, before a row
 * is stored or anything is sent, so a workspace that is already over its limit when this ships gets
 * nothing: only a refusal or stop after the flag is on counts.
 *
 * Exactly once: the period is claimed by inserting a plan_limit_emails row (unique on workspace,
 * period end and kind) before the mail goes out, so a restart or a second instance finds the row
 * and sends nothing. A send that fails deletes its claim so the next refusal can try again. With no
 * period end the once-only row could never be told apart from the next period, so nothing is sent.
 *
 * To: the billing owner; with none, the workspace owners. With the ask-billing-owner flag on for the
 * workspace, also every other human owner and admin, because they can all change the plan (see
 * loadRecipients). People only: an agent has no inbox.
 * Not sent for the internal workspace. Production without a Resend key or APP_URL: log and skip,
 * nothing is claimed. Percent only in the wording, never a token count, no prices. With the
 * stop-screen-topup flag on for the workspace the mail also offers usage credits (a second button
 * to the Billing page, where the top-up is bought), still with no price or rate.
 */
import type { Database } from '@maskin/db'
import { actors, planLimitEmails, sessions, workspaceMembers, workspaces } from '@maskin/db/schema'
import { isEmailConfigured, sendEmail } from '@maskin/email'
import type { UiLanguage } from '@maskin/shared'
import { and, eq, gt, isNotNull, sql } from 'drizzle-orm'
import { trackCapNoticeSent } from '../lib/analytics/cap-notice-events'
import { isInternalWorkspace } from '../lib/analytics/team-member'
import { loadBillingPeople } from '../lib/billing-people'
import { FLAGS, isFlagEnabledForWorkspace } from '../lib/feature-flags'
import { formatLongDate } from '../lib/i18n/format'
import { messageLanguage } from '../lib/i18n/language'
import { t } from '../lib/i18n/translate'
import { logger } from '../lib/logger'
import { button, headline, paragraph, renderEmail } from './email-layout'

export const PLAN_LIMIT_EMAIL_KIND = 'plan_used_up'

const MAX_REMEMBERED = 5_000
// With no billing owner the mail goes to the workspace owners; this caps how many.
const MAX_OWNER_RECIPIENTS = 5
// In-memory guard in front of the database: a refused start repeats on every trigger and chat
// message, so the common repeat must not cost a query. The row is what makes it once-only.
const handled = new Set<string>()
// A scheduled run refused in a workspace nobody has used lately: remembered for a while so the
// repeat costs no query, but not in `handled`, so a person-started refusal later in the same
// period can still send. Expires, so a person who comes back is noticed within the hour.
const DORMANT_RECHECK_MS = 60 * 60_000
const dormant = new Map<string, number>()

/** A person must have started a session in the workspace within this many days for a scheduled refusal to mail. */
export const BACKGROUND_ACTIVE_DAYS = 14

/** True for the start reasons of a scheduled (cron) or event-started trigger run. */
export function isTriggerStartReason(reason: unknown): boolean {
	return reason === 'trigger_cron' || reason === 'trigger_event'
}

const PLAN_NAME: Record<string, string> = {
	trial: 'Trial',
	starter: 'Starter',
	pro: 'Pro',
	team: 'Team',
	ultra: 'Ultra',
	enterprise: 'Enterprise',
}

export interface PlanLimitEmailInput {
	firstName: string
	workspaceName: string
	plan: string
	/** Unix milliseconds of the period end. */
	periodEnd: number
	/** The plan picker in the app. */
	planUrl: string
	/** The reader's saved language; English when left out. */
	language?: UiLanguage
	/** What was refused: something a person started (default), or the workspace's scheduled and event-started runs. */
	kind?: 'person' | 'background'
	/** Where usage credits are bought (the Billing page). Set only when the mail should offer them. */
	topUpUrl?: string
}

export interface PlanLimitEmail {
	subject: string
	text: string
	html: string
}

/** The first word of a person's name, or "there" when the name is empty. */
export function firstNameOf(name: string | null | undefined): string {
	return name?.trim().split(/\s+/)[0] || 'there'
}

/** The mail, as pure text: a paid plan and the trial each have their own wording, and so does a refused background run. */
export function buildPlanLimitEmail(input: PlanLimitEmailInput): PlanLimitEmail {
	const language = input.language ?? 'en'
	const isTrial = input.plan === 'trial'
	const background = input.kind === 'background'
	const planName = PLAN_NAME[input.plan] ?? input.plan
	// A person with no name gets the plain greeting; firstNameOf says "there" for them.
	const greeting =
		language === 'da' && input.firstName === 'there'
			? t(language, 'planLimit.greetingNoName')
			: t(language, 'planLimit.greeting', { name: input.firstName })
	const renewal = formatLongDate(language, new Date(input.periodEnd), 'UTC')
	const subject = t(
		language,
		background
			? isTrial
				? 'planLimit.bgTrialSubject'
				: 'planLimit.bgPaidSubject'
			: isTrial
				? 'planLimit.trialSubject'
				: 'planLimit.paidSubject',
	)
	const body = background
		? isTrial
			? [
					t(language, 'planLimit.bgTrialBody1', { workspace: input.workspaceName }),
					t(language, 'planLimit.bgTrialBody2'),
				]
			: [
					t(language, 'planLimit.bgPaidBody1', {
						workspace: input.workspaceName,
						plan: planName,
						date: renewal,
					}),
					t(language, 'planLimit.bgPaidBody2'),
				]
		: isTrial
			? [
					t(language, 'planLimit.trialBody1', { workspace: input.workspaceName }),
					t(language, 'planLimit.trialBody2'),
				]
			: [
					t(language, 'planLimit.paidBody1', {
						workspace: input.workspaceName,
						plan: planName,
						date: renewal,
					}),
					t(language, 'planLimit.paidBody2'),
				]
	const buttonLabel = t(language, isTrial ? 'planLimit.trialButton' : 'planLimit.paidButton')
	const topUpLabel = t(language, 'planLimit.topUpButton')
	const topUp = input.topUpUrl
		? {
				line: t(language, 'planLimit.topUpLine'),
				url: input.topUpUrl,
			}
		: null
	const signoff = t(language, 'mail.signoff')
	const signature = t(language, 'mail.signature')
	const text = [
		greeting,
		'',
		...body.flatMap((p) => [p, '']),
		...(topUp ? [topUp.line, '', `${topUpLabel}:`, topUp.url, ''] : []),
		`${buttonLabel}:`,
		input.planUrl,
		'',
		signoff,
		signature,
	].join('\n')
	const html = renderEmail({
		preheader: t(
			language,
			background
				? isTrial
					? 'planLimit.bgTrialPreheader'
					: 'planLimit.bgPaidPreheader'
				: isTrial
					? 'planLimit.trialPreheader'
					: 'planLimit.paidPreheader',
		),
		blocks: [
			headline(greeting),
			...body.map(paragraph),
			...(topUp ? [paragraph(topUp.line), button(topUp.url, topUpLabel)] : []),
			button(input.planUrl, buttonLabel),
			paragraph(signoff),
			paragraph(signature),
		],
		language,
	})
	return { subject, text, html }
}

interface Recipient {
	email: string
	name: string
	language: string | null
}

/** The billing owner; with none (or no address for them), the human owners of the workspace. */
async function loadOwnerRecipients(db: Database, workspaceId: string): Promise<Recipient[]> {
	const [ws] = await db
		.select({ billingOwnerId: workspaces.billingOwnerId })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)
	if (ws?.billingOwnerId) {
		const [owner] = await db
			.select({ email: actors.email, name: actors.name, language: actors.language })
			.from(actors)
			.where(
				and(eq(actors.id, ws.billingOwnerId), eq(actors.type, 'human'), isNotNull(actors.email)),
			)
			.limit(1)
		if (owner?.email) return [{ email: owner.email, name: owner.name, language: owner.language }]
	}
	const owners = await db
		.select({ email: actors.email, name: actors.name, language: actors.language })
		.from(workspaceMembers)
		.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				eq(workspaceMembers.role, 'owner'),
				eq(actors.type, 'human'),
				isNotNull(actors.email),
			),
		)
		.limit(MAX_OWNER_RECIPIENTS)
	return owners.flatMap((o) =>
		o.email ? [{ email: o.email, name: o.name, language: o.language }] : [],
	)
}

/**
 * Who gets the mail. Today: the billing owner, or the owners when there is none. With the
 * ask-billing-owner flag on for the workspace: the billing owner plus every other human owner and
 * admin (they can all change the plan), one mail per address, at most MAX_BILLING_PEOPLE people.
 */
async function loadRecipients(db: Database, workspaceId: string): Promise<Recipient[]> {
	if (!isFlagEnabledForWorkspace(workspaceId, FLAGS.ASK_BILLING_OWNER)) {
		return loadOwnerRecipients(db, workspaceId)
	}
	const seen = new Set<string>()
	const out: Recipient[] = []
	for (const p of await loadBillingPeople(db, workspaceId)) {
		const key = p.email?.trim().toLowerCase()
		if (!p.email || !key || seen.has(key)) continue
		seen.add(key)
		out.push({ email: p.email, name: p.name, language: p.language ?? null })
	}
	return out
}

function sendingAllowed(env: NodeJS.ProcessEnv): boolean {
	if (env.NODE_ENV !== 'production') return true
	return isEmailConfigured(env) && Boolean(env.APP_URL?.trim())
}

export interface NotifyPlanLimitInput {
	db: Database
	workspaceId: string
	plan: string
	/** Unix milliseconds of the period end, or null when none is known. */
	periodEnd: number | null
	/** True when a person started the refused start or the stopped run. Always counts. */
	personStarted?: boolean
	/** True when a cron or event trigger started the refused run. Counts only if a person was active in the last 14 days. */
	triggerStarted?: boolean
}

/** One cheap query: did a person start a session in this workspace within the active window? */
async function hasRecentPersonActivity(db: Database, workspaceId: string): Promise<boolean> {
	const since = new Date(Date.now() - BACKGROUND_ACTIVE_DAYS * 24 * 60 * 60_000)
	const [row] = await db
		.select({ id: sessions.id })
		.from(sessions)
		.where(
			and(
				eq(sessions.workspaceId, workspaceId),
				gt(sessions.createdAt, since),
				sql`${sessions.config}->>'start_reason' = 'person'`,
			),
		)
		.limit(1)
	return Boolean(row)
}

/**
 * Sends the plan-used-up mail if it is due. Fire and forget: it never throws, so a refusal is never
 * slowed down or failed by it.
 */
export async function notifyPlanLimitReached(
	input: NotifyPlanLimitInput,
	// Injected so tests never mutate process.env or mock the email package, which the shared
	// integration setup has already loaded by the time a test file registers its mocks.
	{
		env = process.env,
		send = sendEmail,
		trackSent = trackCapNoticeSent,
	}: {
		env?: NodeJS.ProcessEnv
		send?: typeof sendEmail
		trackSent?: typeof trackCapNoticeSent
	} = {},
): Promise<void> {
	const { db, workspaceId, plan, periodEnd, personStarted, triggerStarted } = input
	if (periodEnd === null) return
	// Any other start (an agent's own, a retry, a sweep) sends nothing. Checked before the flag
	// and before any in-memory mark, so such a refusal never uses up the once-per-period slot.
	const background = personStarted !== true
	if (background && triggerStarted !== true) return
	// Cheapest checks first, before any query.
	if (!isFlagEnabledForWorkspace(workspaceId, FLAGS.PLAN_LIMIT_EMAIL)) return
	const key = `${workspaceId}:${periodEnd}`
	if (handled.has(key)) return
	if (isInternalWorkspace(workspaceId)) return
	if (background) {
		// A scheduled run is refused again on every tick. Only a workspace a person used lately is
		// told; a dormant one is remembered for an hour so the repeat costs no query. Neither path
		// touches `handled`: a later person-started refusal in the same period still sends.
		const dormantUntil = dormant.get(key)
		if (dormantUntil !== undefined && dormantUntil > Date.now()) return
		try {
			if (!(await hasRecentPersonActivity(db, workspaceId))) {
				if (dormant.size >= MAX_REMEMBERED) dormant.clear()
				dormant.set(key, Date.now() + DORMANT_RECHECK_MS)
				return
			}
		} catch (err) {
			logger.warn('Plan limit email activity check failed', { workspaceId, error: String(err) })
			return
		}
		// Someone else may have claimed the slot while the check ran.
		if (handled.has(key)) return
	}
	if (handled.size >= MAX_REMEMBERED) handled.clear()
	handled.add(key)

	let claimed = false
	const releaseClaim = async () => {
		if (!claimed) return
		claimed = false
		await db
			.delete(planLimitEmails)
			.where(
				and(
					eq(planLimitEmails.workspaceId, workspaceId),
					eq(planLimitEmails.periodEnd, new Date(periodEnd)),
					eq(planLimitEmails.kind, PLAN_LIMIT_EMAIL_KIND),
				),
			)
			.catch((err) =>
				logger.warn('Plan limit email claim not released', { workspaceId, error: String(err) }),
			)
	}
	try {
		if (!sendingAllowed(env)) {
			logger.warn('Plan limit email skipped: RESEND_API_KEY or APP_URL is not set in production', {
				workspaceId,
			})
			return
		}
		const [claim] = await db
			.insert(planLimitEmails)
			.values({ workspaceId, periodEnd: new Date(periodEnd), kind: PLAN_LIMIT_EMAIL_KIND })
			.onConflictDoNothing()
			.returning({ id: planLimitEmails.id })
		if (!claim) return
		claimed = true

		const recipients = await loadRecipients(db, workspaceId)
		if (recipients.length === 0) {
			// Nobody to tell. Release the claim but keep the in-memory mark, so a refused start that
			// repeats does not query again until the next restart.
			logger.warn('Plan limit email has no recipient', { workspaceId })
			await releaseClaim()
			return
		}
		const [ws] = await db
			.select({ name: workspaces.name })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.limit(1)
		const appUrl = env.APP_URL?.trim().replace(/\/+$/, '') || 'http://localhost:5173'
		const planUrl = `${appUrl}/${workspaceId}/settings/billing?surface=email&block=plan_limit`
		const topUpUrl = isFlagEnabledForWorkspace(workspaceId, FLAGS.STOP_SCREEN_TOPUP)
			? `${appUrl}/${workspaceId}/settings/billing?surface=email&block=plan_limit_topup`
			: undefined

		let delivered = 0
		for (const person of recipients) {
			const mail = buildPlanLimitEmail({
				firstName: firstNameOf(person.name),
				workspaceName: ws?.name ?? 'Maskin',
				plan,
				periodEnd,
				planUrl,
				language: messageLanguage(person.language),
				topUpUrl,
				kind: background ? 'background' : 'person',
			})
			try {
				if (await send({ to: person.email, ...mail })) delivered++
			} catch (err) {
				logger.warn('Plan limit email send failed', { workspaceId, error: String(err) })
			}
		}
		if (delivered === 0) throw new Error('no plan limit email was delivered')
		logger.info('Plan limit email sent', { workspaceId, plan, recipients: delivered })
		void trackSent({ workspaceId, plan })
	} catch (err) {
		logger.warn('Plan limit email not sent', { workspaceId, error: String(err) })
		// Release the claim and the in-memory mark so the next refusal can try again.
		handled.delete(key)
		await releaseClaim()
	}
}

/** Test hook: forget what was handled. */
export function resetPlanLimitEmailForTest(): void {
	handled.clear()
	dormant.clear()
}
