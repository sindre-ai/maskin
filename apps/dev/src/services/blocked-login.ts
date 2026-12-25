/**
 * blocked-login.ts — what happens when chat runs die because Claude cannot be used: the Claude
 * subscription is blocked (usually a payment past due) or the sign-in is dead.
 *
 * Three jobs, all keyed on the CAUSE rather than on the session:
 *   1. One For You card per owner per cause while it stands. A second failing chat updates the
 *      card (how many chats wait) instead of adding another.
 *   2. The failed chat message carries `blocked_cause`, so the chats that are waiting can be found
 *      again without a table of their own.
 *   3. When a turn finishes fine in the workspace, the cause has cleared: the card is resolved and
 *      the last unanswered human message of each waiting chat is re-dispatched, once.
 *
 * Best-effort throughout: the failure is already on the chat, and nothing here may undo that.
 */
import type { Database } from '@maskin/db'
import { actors, messages, notifications, sessions, workspaceMembers } from '@maskin/db/schema'
import { FOR_YOU_KIND, type UiLanguage } from '@maskin/shared'
import { and, asc, desc, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm'
import { recordEvents } from '../lib/events/record-event'
import { messageLanguage } from '../lib/i18n/language'
import { t } from '../lib/i18n/translate'
import { logger } from '../lib/logger'
import { insertNotificationsWithEvents } from '../lib/notifications'
import { resolveSourceActor } from './push-schedule-shared'
import { RUN_DEATH_CARD_RANK } from './run-death-alerts'

export type BlockedCause = 'billing' | 'sign_in'

export const BLOCKED_LOGIN_SOURCE = 'blocked_login_alert'

/** Where a person fixes the Claude subscription. */
export const CLAUDE_BILLING_URL = 'https://claude.ai/settings/billing'

/** A waiting chat is only picked up again within this long of its failure. */
const RESUME_WINDOW_DAYS = 7

const ACTIVE_SESSION_STATUSES = ['pending', 'queued', 'starting', 'running']

/**
 * True when a failed turn says the Claude subscription itself cannot be used. The CLI words it as
 * a blocked or past-due subscription and points at the billing page. Kept apart from the credit
 * banners (an API key with no credit), which have their own handling.
 */
export function isBillingBlockedText(text: string): boolean {
	return /payment\W+(is\W+)?past\W*due|past\W*due\W+payment|subscription\W+(is\W+)?past\W*due|claude\.ai\/settings\/billing/i.test(
		text,
	)
}

/** The plain-words line the chat shows. Says what failed and that it will be retried. */
export function blockedLoginChatMessage(cause: BlockedCause, ranTools: boolean): string {
	const done = ranTools ? ' Some steps may already be done.' : ''
	if (cause === 'billing') {
		return `Claude is not available to this workspace right now: the Claude subscription is blocked, usually because a payment is past due. Your message was not answered.${done} I have told the workspace owners, and I will pick your message back up by myself once Claude works again.`
	}
	return `Claude is not available to this workspace right now: the sign-in with Claude was lost. Your message was not answered.${done} I have told the workspace owners, and I will pick your message back up by myself once Claude works again.`
}

function fixLink(cause: BlockedCause, workspaceId: string): string {
	if (cause === 'billing') return CLAUDE_BILLING_URL
	const base = process.env.APP_URL?.trim().replace(/\/+$/, '') || 'http://localhost:5173'
	return `${base}/${workspaceId}/settings/keys`
}

function cardText(cause: BlockedCause, workspaceId: string, waiting: number, language: UiLanguage) {
	const link = fixLink(cause, workspaceId)
	const which = cause === 'billing' ? 'billing' : 'signIn'
	return {
		headline: t(language, `card.blocked.headline.${which}`),
		rationale: t(language, 'card.blocked.rationale', {
			count: waiting,
			what: t(language, `card.blocked.what.${which}`),
			fix: t(language, `card.blocked.fix.${which}`, { link }),
		}),
	}
}

/** Open (not yet resolved) cards of this cause, per owner. */
async function openCards(
	db: Database,
	workspaceId: string,
	cause?: BlockedCause,
	createdBefore?: Date,
) {
	return db
		.select({ id: notifications.id, targetActorId: notifications.targetActorId })
		.from(notifications)
		.where(
			and(
				eq(notifications.workspaceId, workspaceId),
				inArray(notifications.status, ['pending', 'seen']),
				sql`${notifications.metadata}->>'source' = ${BLOCKED_LOGIN_SOURCE}`,
				...(cause ? [sql`${notifications.metadata}->>'cause' = ${cause}`] : []),
				...(createdBefore ? [lt(notifications.createdAt, createdBefore)] : []),
			),
		)
}

/** How many chats currently wait on this cause. */
async function countWaiting(db: Database, workspaceId: string, cause: BlockedCause) {
	const rows = await db
		.select({ conversationId: messages.conversationId })
		.from(messages)
		.where(waitingFilter(workspaceId, cause))
	return new Set(rows.map((r) => r.conversationId)).size
}

function waitingFilter(workspaceId: string, cause?: BlockedCause, createdBefore?: Date) {
	const since = new Date(Date.now() - RESUME_WINDOW_DAYS * 24 * 60 * 60 * 1000)
	return and(
		eq(messages.kind, 'message'),
		gt(messages.createdAt, since),
		isNull(messages.deletedAt),
		sql`${messages.metadata}->'final_output'->>'workspace_blocked' = 'true'`,
		sql`${messages.metadata}->'final_output'->>'resume_claimed' IS NULL`,
		sql`${messages.conversationId} IN (SELECT id FROM conversations WHERE workspace_id = ${workspaceId})`,
		...(cause ? [sql`${messages.metadata}->'final_output'->>'blocked_cause' = ${cause}`] : []),
		...(createdBefore ? [lt(messages.createdAt, createdBefore)] : []),
	)
}

/**
 * Tells the workspace owners about a blocked Claude, once per cause while it stands. The first
 * failing chat writes the card; later ones update it in place. Never throws.
 * Call it AFTER the failed chat message is saved, so that chat is counted as waiting.
 */
export async function raiseBlockedLoginAlert(
	db: Database,
	args: { workspaceId: string; cause: BlockedCause; sessionId?: string | null },
): Promise<'created' | 'updated' | 'skipped'> {
	try {
		const { workspaceId, cause } = args
		const owners = await db
			.select({ id: actors.id, language: actors.language })
			.from(workspaceMembers)
			.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
			.where(
				and(
					eq(workspaceMembers.workspaceId, workspaceId),
					eq(workspaceMembers.role, 'owner'),
					eq(actors.type, 'human'),
				),
			)
			.orderBy(asc(actors.id))
		const waiting = Math.max(1, await countWaiting(db, workspaceId, cause))
		const languageOf = new Map(owners.map((o) => [o.id, messageLanguage(o.language)]))

		return await db.transaction(async (tx) => {
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtext(${`${BLOCKED_LOGIN_SOURCE}:${workspaceId}:${cause}`}))`,
			)
			const open = await openCards(tx as unknown as Database, workspaceId, cause)
			const have = new Set(open.map((c) => c.targetActorId))
			let result: 'created' | 'updated' | 'skipped' = 'skipped'

			// A card that is already open is reworded in its owner's language as the count changes.
			for (const card of open) {
				const text = cardText(
					cause,
					workspaceId,
					waiting,
					languageOf.get(card.targetActorId as string) ?? 'en',
				)
				await tx
					.update(notifications)
					.set({
						title: text.headline,
						content: text.rationale,
						metadata: sql`${notifications.metadata} || ${JSON.stringify({
							headline: text.headline,
							rationale: text.rationale,
							waiting,
						})}::jsonb`,
						updatedAt: new Date(),
					})
					.where(eq(notifications.id, card.id))
				await recordEvents(tx, [
					{
						workspaceId,
						actorId: owners[0]?.id ?? (card.targetActorId as string),
						action: 'updated',
						entityType: 'notification',
						entityId: card.id,
						data: { source: BLOCKED_LOGIN_SOURCE, cause, waiting },
					},
				])
				result = 'updated'
			}

			for (const owner of owners) {
				if (have.has(owner.id)) continue
				const text = cardText(cause, workspaceId, waiting, languageOf.get(owner.id) ?? 'en')
				const sourceActorId = await resolveSourceActor(
					tx as unknown as Database,
					workspaceId,
					owner.id,
				)
				if (!sourceActorId) continue
				const rows = await insertNotificationsWithEvents(tx, {
					workspaceId,
					actorId: sourceActorId,
					rows: [
						{
							workspaceId,
							type: 'needs_input',
							title: text.headline,
							content: text.rationale,
							sourceActorId,
							targetActorId: owner.id,
							sessionId: args.sessionId ?? null,
							status: 'pending',
							metadata: {
								kind: FOR_YOU_KIND,
								rank: RUN_DEATH_CARD_RANK,
								headline: text.headline,
								rationale: text.rationale,
								source: BLOCKED_LOGIN_SOURCE,
								cause,
								waiting,
							},
						},
					],
				})
				if (rows.length > 0) result = 'created'
			}
			return result
		})
	} catch (err) {
		logger.warn('Blocked login alert failed', {
			workspaceId: args.workspaceId,
			error: String(err),
		})
		return 'skipped'
	}
}

export type ResumeChat = (args: {
	conversationId: string
	workspaceId: string
	agentId: string
}) => Promise<void>

/**
 * The cause has cleared: a session that STARTED at `startedAt` finished a turn fine in this
 * workspace. Only cards and failures older than that start count, so a turn from a session that was
 * already running before the failure cannot clear it early. Resolves the owners' cards
 * and re-dispatches the last unanswered message of every chat that was waiting, once each.
 * A chat where a newer session is already live is left alone, and so is one whose failure notice is no longer the
 * last thing said in it (someone answered or moved on). If a re-dispatch throws, that chat's claim is
 * handed back and the cards stay open, so the next clean turn tries again. Returns how many chats
 * were re-dispatched.
 * Never throws.
 */
export async function resumeBlockedChats(
	db: Database,
	workspaceId: string,
	resume: ResumeChat,
	startedAt: Date,
): Promise<number> {
	try {
		// A blocked workspace always has an open card (raised right after the failure). Checking it
		// first keeps the common case, a turn finishing in a healthy workspace, to one small query.
		const cards = await openCards(db, workspaceId, undefined, startedAt)
		if (cards.length === 0) return 0
		const waiting = await db
			.select({
				id: messages.id,
				conversationId: messages.conversationId,
				actorId: messages.actorId,
				createdAt: messages.createdAt,
			})
			.from(messages)
			.where(waitingFilter(workspaceId, undefined, startedAt))
			.orderBy(desc(messages.id))
		let resumed = 0
		let failed = 0
		const seenChats = new Set<string>()
		for (const failure of waiting) {
			// Claim first, so two replicas or two finished turns cannot both re-dispatch it.
			const claimed = await db
				.update(messages)
				.set({
					metadata: sql`jsonb_set(${messages.metadata}, '{final_output,resume_claimed}', 'true'::jsonb)`,
				})
				.where(
					and(
						eq(messages.id, failure.id),
						sql`${messages.metadata}->'final_output'->>'resume_claimed' IS NULL`,
					),
				)
				.returning({ id: messages.id })
			if (claimed.length === 0) continue
			// Only the newest failure of a chat is re-dispatched; older ones are just marked.
			if (seenChats.has(failure.conversationId)) continue
			seenChats.add(failure.conversationId)

			const [latest] = await db
				.select({ id: messages.id })
				.from(messages)
				.where(
					and(eq(messages.conversationId, failure.conversationId), eq(messages.kind, 'message')),
				)
				.orderBy(desc(messages.id))
				.limit(1)
			if (latest?.id !== failure.id) continue

			const [live] = await db
				.select({ id: sessions.id })
				.from(sessions)
				.where(
					and(
						eq(sessions.conversationId, failure.conversationId),
						inArray(sessions.status, ACTIVE_SESSION_STATUSES),
						// The session that failed may still be open; only a newer one is already on it.
						gt(sessions.createdAt, failure.createdAt),
					),
				)
				.limit(1)
			if (live) continue

			try {
				await resume({
					conversationId: failure.conversationId,
					workspaceId,
					agentId: failure.actorId,
				})
				resumed++
			} catch (err) {
				failed++
				logger.warn('Could not re-dispatch a chat after Claude came back', {
					conversationId: failure.conversationId,
					error: String(err),
				})
				// Hand the claim back so the next clean turn tries this chat again.
				await db
					.update(messages)
					.set({ metadata: sql`${messages.metadata} #- '{final_output,resume_claimed}'` })
					.where(eq(messages.id, failure.id))
			}
		}

		// A chat that could not be picked up keeps the owners' card open: closing it would hide a
		// message that still waits.
		if (failed > 0) return resumed
		for (const card of cards) {
			await db
				.update(notifications)
				.set({ status: 'resolved', resolvedAt: new Date(), updatedAt: new Date() })
				.where(eq(notifications.id, card.id))
		}
		return resumed
	} catch (err) {
		logger.warn('Resuming blocked chats failed', { workspaceId, error: String(err) })
		return 0
	}
}
