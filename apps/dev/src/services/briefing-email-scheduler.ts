/**
 * briefing-email-scheduler.ts — the digest email: one mail a day of what waits on the person and
 * what they have not opened yet, with a teaching block on the first three.
 *
 * Sits beside the daily briefing push and reads the waiting questions from the same For You function
 * the app and the push read, inside the 14 day cap. It has its OWN recipient query because the push only reaches people with a saved preferences row, a stored
 * timezone, the briefing switch on and a push device; a new sign-up has none of those.
 *
 * Who gets it (EMAIL_RECIPIENT_RULE_SQL, runnable on its own and read-only): a saved email choice
 * always wins. With no saved choice (empty column, or no row at all), any real action the person
 * authored in the activity log in the last 30 days counts as on. Everyone else is off. Two kinds
 * of activity rows are not a person's own doing and do not count: the bulk 'integration created'
 * rows and the 'notification settings created' rows.
 *
 * Rhythm: daily (the default, also when the choice is empty) or weekly. A weekly person gets a mail
 * only when the last send was WEEKLY_GAP_DAYS or more days ago, on top of the step spacing below,
 * and the mail looks back over the whole week. A day with nothing to say sends nothing and does not
 * use up the week: the next tick looks again. Off is the email switch, not a rhythm.
 *
 * When: at 08:00 UTC, or the briefing time in the person's stored timezone. A new sign-up gets
 * step 1 on or after account day 1, step 2 on or after day 3, step 3 on or after day 7. An
 * existing member with no saved choice starts at step 1 on the first tick, then gets step 2 two
 * days and step 3 four days later (the same spacing). After step 3 the mail is the plain daily
 * summary. Steps are never skipped, one mail per day at most. With nothing to say nothing is sent
 * and the step is not used up.
 *
 * Each mail is one digest (see briefing-email-text.ts and digest-email-data.ts): per workspace with
 * something to say, a security card if one is marked, new questions, the top waiting ones, a "same
 * as yesterday" line, one link to the rest and one mentions line. "New" and mentions look back 24
 * hours, or since the last mail for a weekly person, at most MAX_LOOKBACK_DAYS. A person with no
 * waiting question and no mention in that window gets nothing, unless work moved: any Last 24 hours
 * tile above zero or an agent row sends "{workspace}: nothing waits on you". Goals alone never
 * count. The first three mails keep their spacing (steps) but carry no lesson: a new workspace's first mail is only what waits and one
 * Open button. What headed each mail is stored under lifecycle_sent.digest_headed when the mail is claimed.
 *
 * Marketplace pick (opt-in): for someone who switched picks on, a daily mail after the first three
 * may carry one Marketplace flow below the summary (marketplace-pick.ts), at most one every 7 days.
 * A pick only joins a mail that is already going out: with nothing to say nothing is sent, pick or
 * not. The week is claimed together with the mail and released with it.
 *
 * Production without a Resend key, APP_URL or stop-link secret: log and skip, nothing is claimed.
 * Killswitch env FEATURE_BRIEFING_EMAIL skips the tick: in production unless it is exactly 1,
 * elsewhere when it is 0. The push is not affected.
 */
import type { Database } from '@maskin/db'
import { workspaceMembers } from '@maskin/db/schema'
import { EmailSendError, isEmailConfigured, sendEmail } from '@maskin/email'
import type { EmailRhythm, UiLanguage } from '@maskin/shared'
import { and, eq, sql } from 'drizzle-orm'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { buildEmailFeedbackUrl } from '../lib/email-feedback-token'
import { buildEmailPickDismissUrl } from '../lib/email-pick-token'
import { buildEmailStopUrl } from '../lib/email-stop-link'
import { isEmailStopConfigured } from '../lib/email-stop-token'
import { messageLanguage } from '../lib/i18n/language'
import { t } from '../lib/i18n/translate'
import { localClock, localTimeReached } from '../lib/local-time'
import { logger } from '../lib/logger'
import {
	DIGEST_MAIL_KIND,
	MAIL_TAG_ACTOR,
	MAIL_TAG_KIND,
	MAIL_TAG_STEP,
	MAIL_TAG_WORKSPACE,
} from '../lib/mail-events/engagement'
import { buildSummaryEmail, emailRole } from './briefing-email-text'
import type { EmailRole, EmailStep, PickBlock } from './briefing-email-text'
import { loadDigest } from './digest-email-data'
import { loadMarketplacePick, pickWeekOpen } from './marketplace-pick'

const TICK_MS = 60_000
export const EMAIL_KILLSWITCH_ENV_VAR = 'FEATURE_BRIEFING_EMAIL'
/**
 * True when the email switch stops sending. In production only an exact "1" sends, so an unset or
 * empty value sends nothing; elsewhere only an exact "0" stops it, so tests and local runs send.
 */
export function emailSwitchedOff(env: NodeJS.ProcessEnv): boolean {
	if (env.NODE_ENV === 'production') return env[EMAIL_KILLSWITCH_ENV_VAR] !== '1'
	return env[EMAIL_KILLSWITCH_ENV_VAR] === '0'
}
/** How long after the send time a late tick may still send the "morning" mail. */
export const EMAIL_CATCH_UP_WINDOW_MINUTES = 180
/** Send time for a person with no stored timezone: 08:00 UTC. */
const DEFAULT_SEND_MINUTE = 480
/** A person with nothing to say is re-checked at most this often within the window. */
const EMPTY_RECHECK_MS = 10 * 60_000
export const ACTIVE_WINDOW_DAYS = 30
const DAY_MS = 86_400_000
const MAX_LOOKBACK_DAYS = 7
/** A weekly person is mailed when the last send is this many days back or more. */
export const WEEKLY_GAP_DAYS = 6
/** Account age (in days) at which onboarding steps 1, 2 and 3 are due. */
export const STEP_DUE_DAYS = [1, 3, 7] as const
/** Days that must pass after the previous mail before step 2 and step 3 (index = counter). */
const STEP_GAP_DAYS = [0, 2, 4] as const
const BATCH = 500

/**
 * The recipient rule as one read-only query. `sinceExpr` is the start of the activity window as a
 * SQL timestamp expression; `extra` is an optional trailing clause (paging). Run it with
 * `now() - interval '30 days'` and no extra clause to count who the rule reaches today.
 */
export function emailRecipientRuleSql(
	sinceExpr = `now() - interval '${ACTIVE_WINDOW_DAYS} days'`,
	extra = '',
): string {
	return `
SELECT
  a.id AS actor_id,
  a.email AS email,
  a.language AS language,
  a.created_at AS created_at,
  p.actor_id IS NOT NULL AS has_row,
  p.email_digest_enabled AS email_digest_enabled,
  COALESCE(p.email_onboarding_step, 0) AS email_onboarding_step,
  p.email_last_sent_on::text AS email_last_sent_on,
  p.lifecycle_sent->>'digest_headed' AS email_last_headed,
  p.email_rhythm AS email_rhythm,
  p.timezone AS timezone,
  p.briefing_time AS briefing_time,
  COALESCE(p.marketplace_picks_enabled, false) AS marketplace_picks_enabled,
  COALESCE(p.marketplace_dismissed_loop_ids, '{}'::uuid[]) AS marketplace_dismissed_loop_ids,
  p.marketplace_pick_last_sent_on::text AS marketplace_pick_last_sent_on,
  COALESCE(p.muted_workspace_ids, '{}'::uuid[]) AS muted_workspace_ids
FROM actors a
LEFT JOIN notification_preferences p ON p.actor_id = a.id
WHERE a.type = 'human'
  AND a.email IS NOT NULL
  AND (
    p.email_digest_enabled IS TRUE
    OR (
      p.email_digest_enabled IS NULL
      AND EXISTS (
        SELECT 1 FROM events e
        WHERE e.actor_id = a.id
          AND e.workspace_id IN (SELECT wm.workspace_id FROM workspace_members wm WHERE wm.actor_id = a.id)
          AND e.created_at > ${sinceExpr}
          AND NOT (e.entity_type = 'integration' AND e.action = 'created')
          AND NOT (e.entity_type = 'notification_preferences' AND e.action = 'created')
      )
    )
  )
${extra}`
}

export interface EmailRecipientRow {
	actorId: string
	email: string
	/** The person's saved language: da, en or null for Device. */
	language?: string | null
	createdAt: Date
	hasRow: boolean
	/** True or null here: a saved "off" is never selected. Null means no saved choice. */
	emailDigestEnabled: boolean | null
	emailOnboardingStep: number
	emailLastSentOn: string | null
	/** What headed the last mail: question key to fingerprint. Null means none yet. */
	emailLastHeaded: Record<string, string> | null
	/** Null means no saved rhythm, which is daily. */
	emailRhythm: string | null
	timezone: string | null
	briefingTime: number | null
	marketplacePicksEnabled: boolean
	marketplaceDismissedLoopIds: string[]
	marketplacePickLastSentOn: string | null
	mutedWorkspaceIds: string[]
}

type RawRecipient = {
	actor_id: string
	email: string
	language?: string | null
	created_at: Date | string
	has_row: boolean
	email_digest_enabled: boolean | null
	email_onboarding_step: number
	email_last_sent_on: string | null
	email_last_headed: Record<string, string> | string | null
	email_rhythm: string | null
	timezone: string | null
	briefing_time: number | null
	marketplace_picks_enabled: boolean
	marketplace_dismissed_loop_ids: string[] | string
	marketplace_pick_last_sent_on: string | null
	muted_workspace_ids: string[] | string
}

function parseUuidArray(value: string[] | string): string[] {
	if (Array.isArray(value)) return value
	const inner = value.replace(/^\{|\}$/g, '')
	return inner ? inner.split(',') : []
}

/** Read-only: who the recipient rule reaches now, in actor id order, after `after`. */
export async function selectEmailRecipients(
	db: Database,
	now: Date,
	opts: { after?: string | null; limit?: number } = {},
): Promise<EmailRecipientRow[]> {
	const since = new Date(now.getTime() - ACTIVE_WINDOW_DAYS * 86_400_000).toISOString()
	const after = opts.after ? `AND a.id > '${opts.after.replace(/[^0-9a-f-]/gi, '')}'::uuid` : ''
	const limit = opts.limit ? `LIMIT ${Math.floor(opts.limit)}` : ''
	const rows = (await db.execute(
		sql.raw(emailRecipientRuleSql(`'${since}'::timestamptz`, `${after}\nORDER BY a.id\n${limit}`)),
	)) as unknown as RawRecipient[]
	return rows.map((r) => ({
		actorId: r.actor_id,
		email: r.email,
		language: r.language ?? null,
		createdAt: new Date(r.created_at),
		hasRow: r.has_row,
		emailDigestEnabled: r.email_digest_enabled,
		emailOnboardingStep: Number(r.email_onboarding_step),
		emailLastSentOn: r.email_last_sent_on,
		emailLastHeaded: parseHeaded(r.email_last_headed),
		emailRhythm: r.email_rhythm,
		timezone: r.timezone,
		briefingTime: r.briefing_time === null ? null : Number(r.briefing_time),
		marketplacePicksEnabled: r.marketplace_picks_enabled === true,
		marketplaceDismissedLoopIds: parseUuidArray(r.marketplace_dismissed_loop_ids),
		marketplacePickLastSentOn: r.marketplace_pick_last_sent_on,
		mutedWorkspaceIds: parseUuidArray(r.muted_workspace_ids),
	}))
}

function parseHeaded(value: Record<string, string> | string | null): Record<string, string> | null {
	if (value === null || value === undefined) return null
	if (typeof value !== 'string') return value
	try {
		const parsed = JSON.parse(value) as unknown
		return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : null
	} catch {
		return null
	}
}

function dayNumber(isoDate: string): number {
	return Math.floor(Date.parse(`${isoDate}T00:00:00Z`) / 86_400_000)
}

/**
 * Pure: which mail is due for this person on this local date, or null. `ageDays` counts local
 * calendar days since sign-up. A person with no saved choice (an existing member) skips the
 * age wait for step 1 only; steps 2 and 3 keep their spacing from the previous send.
 */
export function dueEmailStep(
	row: Pick<
		EmailRecipientRow,
		'emailDigestEnabled' | 'emailOnboardingStep' | 'emailLastSentOn' | 'emailRhythm'
	>,
	localDate: string,
	ageDays: number,
): { step: EmailStep; nextCounter: number } | null {
	if (row.emailLastSentOn && row.emailLastSentOn >= localDate) return null
	// Weekly sits on top of everything below: the step spacing and the age wait still apply.
	if (
		row.emailRhythm === 'weekly' &&
		row.emailLastSentOn &&
		dayNumber(localDate) - dayNumber(row.emailLastSentOn) < WEEKLY_GAP_DAYS
	) {
		return null
	}
	const counter = Math.min(Math.max(row.emailOnboardingStep, 0), 3)
	if (counter === 3) return { step: 'daily', nextCounter: 3 }
	const existingMemberStart = counter === 0 && row.emailDigestEnabled === null
	if (ageDays < (STEP_DUE_DAYS[counter] as number) && !existingMemberStart) return null
	if (counter > 0 && row.emailLastSentOn) {
		const gap = dayNumber(localDate) - dayNumber(row.emailLastSentOn)
		if (gap < (STEP_GAP_DAYS[counter] as number)) return null
	}
	const next = (counter + 1) as 1 | 2 | 3
	return { step: next, nextCounter: next }
}

/**
 * Pure: how many days a weekly person's Updates look back over. Since the last mail, at least one
 * day and at most a week; the first weekly mail looks back the whole week. A daily person always
 * looks back one day.
 */
export function lookbackDays(
	rhythm: string | null,
	lastSentOn: string | null,
	localDate: string,
): number {
	if (!lastSentOn) return rhythm === 'weekly' ? MAX_LOOKBACK_DAYS : 1
	return Math.min(Math.max(dayNumber(localDate) - dayNumber(lastSentOn), 1), MAX_LOOKBACK_DAYS)
}

export class BriefingEmailScheduler {
	private timer: NodeJS.Timeout | null = null
	private running = false
	/** actorId -> epoch ms before which a person with an empty summary is not re-checked. */
	private emptyUntil = new Map<string, number>()
	private warnedUnconfigured = 0

	constructor(
		private db: Database,
		private env: NodeJS.ProcessEnv = process.env,
	) {}

	start(): void {
		if (this.timer) return
		this.timer = setInterval(() => {
			this.tick().catch((err) =>
				logger.error('BriefingEmailScheduler tick failed', { error: String(err) }),
			)
		}, TICK_MS)
		this.timer.unref?.()
		logger.info('BriefingEmailScheduler started', { tickMs: TICK_MS })
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer)
			this.timer = null
		}
	}

	/** Public for test injection; returns how many emails this tick sent. */
	async tick(now: Date = new Date()): Promise<number> {
		if (this.running) return 0
		if (emailSwitchedOff(this.env)) return 0
		if (this.env.NODE_ENV === 'production' && !this.productionReady(now)) return 0
		this.running = true
		let sent = 0
		try {
			for (const [id, until] of this.emptyUntil) {
				if (until <= now.getTime()) this.emptyUntil.delete(id)
			}
			let after: string | null = null
			for (;;) {
				const batch: EmailRecipientRow[] = await selectEmailRecipients(this.db, now, {
					after,
					limit: BATCH,
				})
				for (const row of batch) {
					try {
						if (await this.processActor(row, now)) sent++
					} catch (err) {
						logger.warn('Summary email for actor failed', {
							actorId: row.actorId,
							error: String(err),
						})
					}
				}
				if (batch.length < BATCH) break
				after = (batch[batch.length - 1] as EmailRecipientRow).actorId
			}
		} finally {
			this.running = false
		}
		return sent
	}

	/** In production a missing key or app address means skip and log, never claim a day. */
	private productionReady(now: Date): boolean {
		if (isEmailConfigured(this.env) && this.appUrl() && isEmailStopConfigured()) return true
		// Once an hour, not once a minute.
		if (now.getTime() - this.warnedUnconfigured >= 60 * 60_000) {
			this.warnedUnconfigured = now.getTime()
			logger.warn(
				'Summary email skipped: RESEND_API_KEY, APP_URL or EMAIL_STOP_LINK_SECRET is not set in production',
			)
		}
		return false
	}

	private appUrl(): string | null {
		const url = this.env.APP_URL?.trim().replace(/\/+$/, '')
		return url ? url : null
	}

	private async processActor(row: EmailRecipientRow, now: Date): Promise<boolean> {
		const timezone = row.timezone ?? 'UTC'
		const sendMinute = row.timezone
			? (row.briefingTime ?? DEFAULT_SEND_MINUTE)
			: DEFAULT_SEND_MINUTE
		const clock = localTimeReached(now, timezone, sendMinute, EMAIL_CATCH_UP_WINDOW_MINUTES)
		if (!clock) return false // not yet, window over, or an invalid timezone: never guessed
		if ((this.emptyUntil.get(row.actorId) ?? 0) > now.getTime()) return false

		const created = localClock(row.createdAt, timezone)
		const ageDays = created ? dayNumber(clock.date) - dayNumber(created.date) : 0
		const due = dueEmailStep(row, clock.date, ageDays)
		if (!due) return false

		// Updates look back a day (a weekly person: since the last mail), so a quiet day does not
		// drop a notification and a busy one is not repeated.
		const lookbackMs =
			(row.emailRhythm === 'weekly'
				? lookbackDays(row.emailRhythm, row.emailLastSentOn, clock.date)
				: 1) * DAY_MS
		const language = messageLanguage(row.language)
		const digest = await loadDigest(this.db, {
			actorId: row.actorId,
			mutedWorkspaceIds: row.mutedWorkspaceIds,
			now,
			lookbackMs,
			language,
			lastHeaded: row.emailLastHeaded ?? {},
			timezone: row.timezone,
		})
		const anchorWorkspaceId = digest.anchorWorkspaceId
		// Nothing waits, no mention and no work moved in the Last 24 hours: no mail, and the step is
		// not used up. Work moved with nothing waiting still sends (digest.movedAnchor names the workspace).
		if (!anchorWorkspaceId) {
			this.emptyUntil.set(row.actorId, now.getTime() + EMPTY_RECHECK_MS)
			return false
		}

		const appUrl = this.appUrl() ?? 'http://localhost:5173'
		const role = await this.roleIn(row.actorId, anchorWorkspaceId)
		const pick = await this.choosePickBlock(
			row,
			due.step,
			clock.date,
			anchorWorkspaceId,
			appUrl,
			language,
		)
		const canSign = isEmailStopConfigured()
		const mail = buildSummaryEmail({
			digest,
			appUrl,
			timezone,
			now,
			sendTime: `${String(Math.floor(sendMinute / 60)).padStart(2, '0')}:${String(sendMinute % 60).padStart(2, '0')}`,
			rhythm: row.emailRhythm,
			stopUrl: buildEmailStopUrl(row.actorId, this.env),
			feedbackYesUrl: canSign ? buildEmailFeedbackUrl(row.actorId, 'yes', this.env) : null,
			feedbackNoUrl: canSign ? buildEmailFeedbackUrl(row.actorId, 'no', this.env) : null,
			pick: pick?.block ?? null,
			language,
		})

		const pickOn = pick ? clock.date : null
		if (!(await this.claim(row, clock.date, due.nextCounter, pickOn, digest.headed))) return false
		try {
			await sendEmail({
				to: row.email,
				...mail,
				// Resend echoes these on every open and click, so the webhook can name the person
				// and workspace without an address (lib/mail-events/engagement.ts).
				tags: [
					{ name: MAIL_TAG_KIND, value: DIGEST_MAIL_KIND },
					{ name: MAIL_TAG_ACTOR, value: row.actorId },
					{ name: MAIL_TAG_WORKSPACE, value: anchorWorkspaceId },
					{ name: MAIL_TAG_STEP, value: String(due.step) },
				],
			})
		} catch (err) {
			await this.release(row, clock.date, due.nextCounter)
			// The provider's message stays in the log; it is never sent anywhere else.
			logger.warn('Summary email send failed, claim released', {
				actorId: row.actorId,
				error: err instanceof EmailSendError ? err.providerErrorName : String(err),
			})
			return false
		}

		void capturePosthogEvent('email_sent', row.actorId, {
			workspace_id: anchorWorkspaceId,
			actor_id: row.actorId,
			// We sent it, the person did not act: keep it out of human activity.
			actor_type: 'system',
			kind: 'digest',
			step: String(due.step),
			role,
			rhythm: row.emailRhythm === 'weekly' ? ('weekly' satisfies EmailRhythm) : 'daily',
			account_age_days: Math.max(ageDays, 0),
			pick: pick !== null,
			// Numbers only: never a title, a name or any text.
			needs_you_count: digest.waitingCount,
			new_count: digest.freshCount,
			security_count: digest.securityCount,
			mentions_count: digest.mentionsCount,
			workspaces_count: digest.sections.length,
		})
		return true
	}

	/** The person's role in the anchor workspace, for the `email_sent` event. */
	private async roleIn(actorId: string, workspaceId: string): Promise<EmailRole> {
		const [membership] = await this.db
			.select({ role: workspaceMembers.role })
			.from(workspaceMembers)
			.where(
				and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.actorId, actorId)),
			)
			.limit(1)
		return emailRole(membership?.role)
	}

	/**
	 * The pick for this mail, or null. Only for someone who switched picks on, only on the plain
	 * daily mail (never in the first three), at most one every 7 days, and only when the rule finds
	 * a flow; a dev copy without a stop-link secret cannot sign the "Not useful" link, so no pick.
	 */
	private async choosePickBlock(
		row: EmailRecipientRow,
		step: EmailStep,
		localDate: string,
		workspaceId: string,
		appUrl: string,
		language: UiLanguage,
	): Promise<{ block: PickBlock } | null> {
		if (!row.marketplacePicksEnabled || step !== 'daily') return null
		if (!pickWeekOpen(row.marketplacePickLastSentOn, localDate)) return null
		if (!isEmailStopConfigured()) return null
		const found = await loadMarketplacePick(this.db, workspaceId, row.marketplaceDismissedLoopIds)
		if (!found) return null
		return {
			block: {
				name: found.flow.name,
				description: found.flow.description,
				why: t(language, 'digest.pickWhy', { have: found.have, useCase: found.useCase }),
				url: `${appUrl}/install/${found.flow.slug}?surface=email&block=pick`,
				dismissUrl: buildEmailPickDismissUrl(row.actorId, found.flow.id, this.env),
			},
		}
	}

	/**
	 * Take the step with one conditional write: it only succeeds while the row still shows what
	 * this tick read. Someone with no row gets one (email on); someone with an empty choice gets it
	 * filled. A person who has switched email off since the read matches nothing.
	 */
	private async claim(
		row: EmailRecipientRow,
		localDate: string,
		counter: number,
		pickOn: string | null,
		headed: Record<string, string>,
	): Promise<boolean> {
		const headedJson = JSON.stringify(headed)
		if (!row.hasRow) {
			const inserted = await this.db.execute(sql`
				INSERT INTO notification_preferences
					(actor_id, email_digest_enabled, email_onboarding_step, email_last_sent_on, lifecycle_sent)
				VALUES (${row.actorId}, true, ${counter}, ${localDate}::date,
					jsonb_build_object('digest_headed', ${headedJson}::text))
				ON CONFLICT (actor_id) DO NOTHING
				RETURNING actor_id`)
			return (inserted as unknown as unknown[]).length > 0
		}
		const claimed = await this.db.execute(sql`
			UPDATE notification_preferences
			SET email_digest_enabled = true,
				email_onboarding_step = ${counter},
				email_last_sent_on = ${localDate}::date,
				lifecycle_sent = lifecycle_sent || jsonb_build_object('digest_headed', ${headedJson}::text),
				marketplace_pick_last_sent_on = COALESCE(${pickOn}::date, marketplace_pick_last_sent_on),
				updated_at = now()
			WHERE actor_id = ${row.actorId}
				AND email_digest_enabled IS NOT DISTINCT FROM ${row.emailDigestEnabled}::boolean
				AND COALESCE(email_onboarding_step, 0) = ${row.emailOnboardingStep}
				AND email_last_sent_on IS NOT DISTINCT FROM ${row.emailLastSentOn}::date
			RETURNING actor_id`)
		return (claimed as unknown as unknown[]).length > 0
	}

	/** Undo a claim whose send failed, only if nothing else has moved the row since. */
	private async release(row: EmailRecipientRow, localDate: string, counter: number): Promise<void> {
		if (!row.hasRow) {
			await this.db.execute(sql`
				DELETE FROM notification_preferences
				WHERE actor_id = ${row.actorId}
					AND email_onboarding_step = ${counter}
					AND email_last_sent_on = ${localDate}::date`)
			return
		}
		const previousHeaded = row.emailLastHeaded ? JSON.stringify(row.emailLastHeaded) : null
		await this.db.execute(sql`
			UPDATE notification_preferences
			SET email_digest_enabled = ${row.emailDigestEnabled}::boolean,
				email_onboarding_step = ${row.emailOnboardingStep},
				email_last_sent_on = ${row.emailLastSentOn}::date,
				lifecycle_sent = CASE WHEN ${previousHeaded}::text IS NULL THEN lifecycle_sent - 'digest_headed'
					ELSE lifecycle_sent || jsonb_build_object('digest_headed', ${previousHeaded}::text) END,
				marketplace_pick_last_sent_on = ${row.marketplacePickLastSentOn}::date
			WHERE actor_id = ${row.actorId}
				AND email_onboarding_step = ${counter}
				AND email_last_sent_on = ${localDate}::date`)
	}
}
