/**
 * ask-billing-owner.ts — a member who cannot change the plan asks the people who can.
 *
 * When the plan is used up or the trial has ended, a plain member sees the plan picker and only
 * learns on checkout that they are not allowed to buy. This is the way out: one tap tells the
 * billing owner and every other human owner and admin (`loadBillingPeople`), with a For You card
 * and one mail each. The card is written by the request, not by a model.
 *
 * Once per person and billing period, stored in the database: the audit event written with the
 * cards is the record (the pattern the morning budget card uses), so it survives a restart and a
 * deleted card. A second tap in the same period sends nothing, so the button cannot be used to
 * nag. The check and the insert run under one advisory lock, so two taps at once also send one.
 *
 * The mail is best effort and never fails the request: the card is already in the app. Percent
 * and prices stay out of the wording, like the plan-used-up mail.
 */
import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import { isEmailConfigured, sendEmail } from '@maskin/email'
import { FOR_YOU_KIND, type UiLanguage } from '@maskin/shared'
import { eq, sql } from 'drizzle-orm'
import { loadBillingPeople } from '../lib/billing-people'
import { messageLanguage } from '../lib/i18n/language'
import { t } from '../lib/i18n/translate'
import { logger } from '../lib/logger'
import { insertNotificationsWithEvents } from '../lib/notifications'
import { button, headline, paragraph, renderEmail } from './email-layout'
import { firstNameOf } from './plan-limit-email'
import { RUN_DEATH_CARD_RANK } from './run-death-alerts'

export const ASK_BILLING_OWNER_SOURCE = 'ask_billing_owner'

export type AskBillingOwnerResult =
	| { status: 'asked'; notified: number }
	| { status: 'already_asked'; notified: 0 }
	| { status: 'nobody_to_ask'; notified: 0 }

export interface AskBillingOwnerInput {
	db: Database
	workspaceId: string
	/** The member asking. Never told about their own request. */
	requesterId: string
	/** Names the billing period, so the ask can be made again in the next one. */
	periodKey: string
	plan: string
}

export function firstName(name: string | null | undefined, language: UiLanguage = 'en'): string {
	return name?.trim().split(/\s+/)[0] || t(language, 'ask.aMember')
}

/**
 * The words of the card and the mail, in the reader's language (English when left out). Pure, so
 * the wording is tested without a database.
 */
export function buildAskText(input: {
	requesterName: string
	plan: string
	planUrl: string
	language?: UiLanguage
}) {
	const language = input.language ?? 'en'
	const trial = input.plan === 'trial'
	const slots = {
		who: firstName(input.requesterName, language),
		verb: t(language, trial ? 'ask.verbTrial' : 'ask.verbPaid'),
	}
	return {
		headline: t(language, 'ask.headline', slots),
		rationale: t(language, 'ask.rationale', { ...slots, url: input.planUrl }),
		subject: t(language, 'ask.subject', slots),
		mailBody: t(language, 'ask.mailBody', slots),
		button: t(language, trial ? 'planLimit.trialButton' : 'planLimit.paidButton'),
	}
}

function sendingAllowed(env: NodeJS.ProcessEnv): boolean {
	if (env.NODE_ENV !== 'production') return true
	return isEmailConfigured(env) && Boolean(env.APP_URL?.trim())
}

export async function askBillingOwner(
	input: AskBillingOwnerInput,
	{
		env = process.env,
		send = sendEmail,
	}: { env?: NodeJS.ProcessEnv; send?: typeof sendEmail } = {},
): Promise<AskBillingOwnerResult> {
	const { db, workspaceId, requesterId, periodKey, plan } = input
	const people = (await loadBillingPeople(db, workspaceId)).filter((p) => p.actorId !== requesterId)
	if (people.length === 0) return { status: 'nobody_to_ask', notified: 0 }

	const [requester] = await db
		.select({ name: actors.name })
		.from(actors)
		.where(eq(actors.id, requesterId))
		.limit(1)
	const appUrl = env.APP_URL?.trim().replace(/\/+$/, '') || 'http://localhost:5173'
	const planUrl = `${appUrl}/${workspaceId}/settings/billing?surface=ask_owner`
	// Each person gets the card and the mail in their own language.
	const textFor = (person: { language?: string | null }) =>
		buildAskText({
			requesterName: requester?.name ?? '',
			plan,
			planUrl,
			language: messageLanguage(person.language),
		})

	const created = await db.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtext(${`${ASK_BILLING_OWNER_SOURCE}:${workspaceId}:${requesterId}`}))`,
		)
		// The claim is the audit event the insert writes (insertNotificationsWithEvents), not the card:
		// a recipient who deletes the card does not let the same person ask again in the period.
		const taken = await tx.execute(sql`
			SELECT 1 FROM events
			WHERE workspace_id = ${workspaceId}
				AND entity_type = 'notification'
				AND action = 'created'
				AND data->'metadata'->>'source' = ${ASK_BILLING_OWNER_SOURCE}
				AND data->'metadata'->>'requester_id' = ${requesterId}
				AND data->'metadata'->>'period_key' = ${periodKey}
			LIMIT 1`)
		if (taken.length > 0) return false
		await insertNotificationsWithEvents(tx, {
			workspaceId,
			actorId: requesterId,
			rows: people.map((p) => {
				const text = textFor(p)
				return {
					workspaceId,
					type: 'needs_input',
					title: text.headline,
					content: text.rationale,
					sourceActorId: requesterId,
					targetActorId: p.actorId,
					status: 'pending',
					metadata: {
						kind: FOR_YOU_KIND,
						rank: RUN_DEATH_CARD_RANK,
						headline: text.headline,
						rationale: text.rationale,
						source: ASK_BILLING_OWNER_SOURCE,
						requester_id: requesterId,
						period_key: periodKey,
					},
				}
			}),
		})
		return true
	})
	if (!created) return { status: 'already_asked', notified: 0 }

	if (!sendingAllowed(env)) {
		logger.warn('Ask billing owner mail skipped: RESEND_API_KEY or APP_URL is not set', {
			workspaceId,
		})
	} else {
		for (const person of people) {
			if (!person.email) continue
			const text = textFor(person)
			const language = messageLanguage(person.language)
			const first = firstNameOf(person.name)
			const greeting =
				language === 'da' && first === 'there'
					? t(language, 'planLimit.greetingNoName')
					: t(language, 'planLimit.greeting', { name: first })
			const signoff = t(language, 'mail.signoff')
			const signature = t(language, 'mail.signature')
			const mail = {
				to: person.email,
				subject: text.subject,
				text: [
					greeting,
					'',
					text.mailBody,
					'',
					`${text.button}:`,
					planUrl,
					'',
					signoff,
					signature,
				].join('\n'),
				html: renderEmail({
					preheader: text.headline,
					blocks: [
						headline(greeting),
						paragraph(text.mailBody),
						button(planUrl, text.button),
						paragraph(signoff),
						paragraph(signature),
					],
					language,
				}),
			}
			try {
				await send(mail)
			} catch (err) {
				logger.warn('Ask billing owner mail failed', { workspaceId, error: String(err) })
			}
		}
	}
	return { status: 'asked', notified: people.length }
}
