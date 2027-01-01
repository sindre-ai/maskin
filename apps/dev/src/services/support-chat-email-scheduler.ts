/**
 * support-chat-email-scheduler.ts — one email to a customer person when a message from the Maskin
 * team in their copy of the support chat has sat unread for 15 minutes.
 *
 * The in-app push (chat-notifications.ts, notifyCustomerOfTeamMessage) goes out first. This is the
 * fallback for a person who did not see it: a message copied from our side (direction to_customer)
 * that is 15 minutes to 24 hours old and that the person has not read (their read mark in the chat
 * is below the message) gets one mail. The newest such message names the mail; every older unread
 * one for the same person and chat is covered by it.
 *
 * At most one mail per person per chat per hour. The claim is a mark on the push row the person
 * already has for the message (notifications.metadata.support_email_sent_at), written by one
 * conditional UPDATE before the mail goes out, so a restart or a second instance cannot send it
 * twice. A failed send removes the mark so the next tick can try again. No new table, no migration.
 * A person with no push row for the message (they joined after it was copied) gets no mail.
 *
 * Only people: the relay actor, a person who left or archived the chat, and anyone with no address
 * are skipped. Counts only in the support_chat_notified event (channel email), never text.
 *
 * Killswitch env FEATURE_SUPPORT_CHAT_EMAIL=0 stops it. Production without a Resend key or APP_URL:
 * log and skip, nothing is claimed.
 */
import type { Database } from '@maskin/db'
import { EmailSendError, isEmailConfigured, sendEmail } from '@maskin/email'
import type { UiLanguage } from '@maskin/shared'
import { sql } from 'drizzle-orm'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { messageLanguage } from '../lib/i18n/language'
import { t } from '../lib/i18n/translate'
import { logger } from '../lib/logger'
import { button, clipAtWord, headline, paragraph, renderEmail } from './email-layout'

const TICK_MS = 60_000
/** How long a message from the team may sit unread before the mail. */
export const SUPPORT_EMAIL_AFTER_MINUTES = 15
/** A message older than this is not mailed any more. */
const SUPPORT_EMAIL_WINDOW_HOURS = 24
/** At most one mail per person per chat in this window. */
export const SUPPORT_EMAIL_MIN_GAP_MINUTES = 60
const BATCH = 100
export const SUPPORT_EMAIL_KILLSWITCH_ENV_VAR = 'FEATURE_SUPPORT_CHAT_EMAIL'
// The three durations above as literal SQL: they are constants of this file, never user input.
const WINDOW_H = sql.raw(String(SUPPORT_EMAIL_WINDOW_HOURS))
const AFTER_M = sql.raw(String(SUPPORT_EMAIL_AFTER_MINUTES))
const GAP_M = sql.raw(String(SUPPORT_EMAIL_MIN_GAP_MINUTES))

export interface DueSupportEmail {
	actorId: string
	email: string
	name: string
	/** The person's saved language: da, en or null for Device. */
	language?: string | null
	workspaceId: string
	conversationId: string
	messageId: number
	senderName: string
	content: string
}

export interface SupportChatEmail {
	subject: string
	text: string
	html: string
}

function firstNameOf(name: string | null | undefined): string {
	return name?.trim().split(/\s+/)[0] || 'there'
}

/** The mail, as pure text. The preview is the message as sent, cut at a word. */
export function buildSupportChatEmail(input: {
	firstName: string
	senderName: string
	preview: string
	chatUrl: string
	/** The reader's saved language; English when left out. */
	language?: UiLanguage
}): SupportChatEmail {
	const language = input.language ?? 'en'
	const greeting =
		language === 'da' && input.firstName === 'there'
			? t(language, 'planLimit.greetingNoName')
			: t(language, 'planLimit.greeting', { name: input.firstName })
	const lead = t(language, 'supportChat.lead', { sender: input.senderName })
	const quote = clipAtWord(input.preview, 280)
	const subject = t(language, 'supportChat.subject', { sender: input.senderName })
	const signoff = t(language, 'mail.signoff')
	const signature = t(language, 'mail.signature')
	const text = [
		greeting,
		'',
		lead,
		'',
		`"${quote}"`,
		'',
		t(language, 'supportChat.openToAnswer'),
		input.chatUrl,
		'',
		signoff,
		signature,
	].join('\n')
	const html = renderEmail({
		preheader: quote,
		blocks: [
			headline(greeting),
			paragraph(lead),
			paragraph(`"${quote}"`),
			button(input.chatUrl, t(language, 'supportChat.open')),
			paragraph(signoff),
			paragraph(signature),
		],
		footerNote: t(language, 'supportChat.footer'),
		language,
	})
	return { subject, text, html }
}

/**
 * True when the killswitch stops sending. Default on; only an exact "0" stops it.
 */
export function supportEmailSwitchedOff(env: NodeJS.ProcessEnv): boolean {
	return env[SUPPORT_EMAIL_KILLSWITCH_ENV_VAR] === '0'
}

function sendingAllowed(env: NodeJS.ProcessEnv): boolean {
	if (env.NODE_ENV !== 'production') return true
	return isEmailConfigured(env) && Boolean(env.APP_URL?.trim())
}

/**
 * The people due a mail right now: one row per person and chat, the newest unread message from the
 * team that is old enough, for a person whose last mail about this chat is over an hour old.
 */
export async function findDueSupportEmails(
	db: Database,
	limit = BATCH,
): Promise<DueSupportEmail[]> {
	const rows = (await db.execute(sql`
		SELECT DISTINCT ON (cp.actor_id, p.customer_conversation_id)
			cp.actor_id AS actor_id,
			a.email AS email,
			a.name AS name,
			a.language AS language,
			p.customer_workspace_id AS workspace_id,
			p.customer_conversation_id AS conversation_id,
			m.id AS message_id,
			m.content AS content,
			COALESCE(m.metadata -> 'relay' ->> 'sender_name', 'Maskin') AS sender_name
		FROM support_relay_pairs p
		INNER JOIN conversations c
			ON c.id = p.customer_conversation_id
			AND c.last_message_at > now() - make_interval(hours => ${WINDOW_H})
		INNER JOIN messages m
			ON m.conversation_id = p.customer_conversation_id
			AND (m.metadata -> 'relay' ->> 'direction') = 'to_customer'
			AND m.created_at <= now() - make_interval(mins => ${AFTER_M})
			AND m.created_at > now() - make_interval(hours => ${WINDOW_H})
		INNER JOIN conversation_participants cp
			ON cp.conversation_id = p.customer_conversation_id
			AND cp.left_at IS NULL
			AND cp.archived = false
			AND COALESCE(cp.last_read_message_id, 0) < m.id
		INNER JOIN actors a
			ON a.id = cp.actor_id
			AND a.type = 'human'
			AND a.email IS NOT NULL
			AND (a.metadata -> 'support_relay') IS NULL
		INNER JOIN notifications n
			ON n.target_actor_id = cp.actor_id
			AND (n.metadata ->> 'conversation_id') = p.customer_conversation_id::text
			AND (n.metadata ->> 'message_id') = m.id::text
			AND (n.metadata ->> 'support_chat') = 'true'
			AND (n.metadata ->> 'support_email_sent_at') IS NULL
		WHERE NOT EXISTS (
			SELECT 1 FROM notifications e
			WHERE e.target_actor_id = cp.actor_id
				AND (e.metadata ->> 'conversation_id') = p.customer_conversation_id::text
				AND (e.metadata ->> 'support_email_sent_at')::timestamptz
					> now() - make_interval(mins => ${GAP_M})
		)
		ORDER BY cp.actor_id, p.customer_conversation_id, m.id DESC
		LIMIT ${limit}
	`)) as unknown as Array<{
		actor_id: string
		email: string
		name: string
		language: string | null
		workspace_id: string
		conversation_id: string
		message_id: number | string
		content: string
		sender_name: string
	}>
	return rows.map((r) => ({
		actorId: r.actor_id,
		email: r.email,
		name: r.name,
		language: r.language ?? null,
		workspaceId: r.workspace_id,
		conversationId: r.conversation_id,
		messageId: Number(r.message_id),
		senderName: r.sender_name,
		content: r.content,
	}))
}

/**
 * Marks every unread push row of this person and chat up to the message as mailed, in one
 * conditional UPDATE. Returns the ids it marked: none means another instance got there first.
 */
async function claim(db: Database, due: DueSupportEmail): Promise<string[]> {
	const rows = (await db.execute(sql`
		UPDATE notifications
		SET metadata = metadata || jsonb_build_object('support_email_sent_at', now()::text)
		WHERE target_actor_id = ${due.actorId}
			AND (metadata ->> 'conversation_id') = ${due.conversationId}
			AND (metadata ->> 'support_chat') = 'true'
			AND (metadata ->> 'support_email_sent_at') IS NULL
			AND (metadata ->> 'message_id')::bigint <= ${due.messageId}
			AND created_at > now() - make_interval(hours => ${WINDOW_H})
		RETURNING id
	`)) as unknown as Array<{ id: string }>
	return rows.map((r) => r.id)
}

async function release(db: Database, ids: string[]): Promise<void> {
	if (ids.length === 0) return
	await db
		.execute(
			sql`UPDATE notifications SET metadata = metadata - 'support_email_sent_at'
				WHERE id IN (${sql.join(
					ids.map((id) => sql`${id}::uuid`),
					sql`, `,
				)})`,
		)
		.catch((err) =>
			logger.warn('Support chat email claim not released', { ids, error: String(err) }),
		)
}

export class SupportChatEmailScheduler {
	private timer: NodeJS.Timeout | null = null
	private running = false

	constructor(
		private db: Database,
		private env: NodeJS.ProcessEnv = process.env,
		private send: typeof sendEmail = sendEmail,
	) {}

	start(): void {
		if (this.timer) return
		this.timer = setInterval(() => {
			this.tick().catch((err) =>
				logger.error('SupportChatEmailScheduler tick failed', { error: String(err) }),
			)
		}, TICK_MS)
		this.timer.unref?.()
		logger.info('SupportChatEmailScheduler started', { tickMs: TICK_MS })
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer)
			this.timer = null
		}
	}

	/** Public for test injection; returns how many mails this tick sent. */
	async tick(): Promise<number> {
		if (this.running) return 0
		if (supportEmailSwitchedOff(this.env)) return 0
		if (!sendingAllowed(this.env)) {
			logger.warn('Support chat email skipped: RESEND_API_KEY or APP_URL is not set in production')
			return 0
		}
		this.running = true
		try {
			const appUrl = this.env.APP_URL?.trim().replace(/\/+$/, '') || 'http://localhost:5173'
			let sent = 0
			for (const due of await findDueSupportEmails(this.db)) {
				const claimed = await claim(this.db, due)
				if (claimed.length === 0) continue
				const mail = buildSupportChatEmail({
					firstName: firstNameOf(due.name),
					senderName: due.senderName,
					preview: due.content,
					language: messageLanguage(due.language),
					chatUrl: `${appUrl}/${due.workspaceId}/chats/${due.conversationId}`,
				})
				try {
					const delivered = await this.send({ to: due.email, ...mail })
					if (!delivered) {
						await release(this.db, claimed)
						continue
					}
					sent++
					void capturePosthogEvent('support_chat_notified', due.actorId, {
						channel: 'email',
						customer_workspace_id: due.workspaceId,
					})
				} catch (err) {
					await release(this.db, claimed)
					logger.warn('Support chat email send failed', {
						conversationId: due.conversationId,
						error: err instanceof EmailSendError ? err.providerErrorName : String(err),
					})
				}
			}
			return sent
		} finally {
			this.running = false
		}
	}
}
