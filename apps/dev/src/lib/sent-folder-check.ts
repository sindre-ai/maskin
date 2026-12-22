import type { Database } from '@maskin/db'
import { objects } from '@maskin/db/schema'
import type { CommentDecision } from '@maskin/shared'
import { and, eq, inArray } from 'drizzle-orm'
import { CLOSED_OBJECT_STATUSES } from './for-you-visibility'
import { canRead, resolveEffectiveLevel } from './integrations/agent-access'
import { getCredential, listActiveIntegrationRows } from './integrations/lookup'
import { TokenManager } from './integrations/oauth/token-manager'
import {
	type GmailThreadMessage,
	readThread,
	searchThreads,
} from './integrations/providers/gmail/mail'
import { readContextFor } from './integrations/read-context'
import { getProvider } from './integrations/registry'
import { logger } from './logger'
import { recordSendOutcome } from './send-closure'

/**
 * Before an agent's send card is posted, look in the Sent folder for the same email.
 *
 * A person sometimes sends the draft themselves from Gmail while it still waits for approval. The
 * card looks the same either way, and a tap on Send would then send the same ask twice in their
 * name. So when an agent posts a card whose drafts are saved email objects, each one is compared
 * with the sent mail of the Gmail accounts that agent may read. A draft that is already there is
 * marked sent (the same record a send leaves, which also closes the task) and the card is
 * refused, with the names of the emails that need no approval.
 *
 * It only ever errs towards asking: any doubt, error or missing access leaves the card as it was.
 * A match needs the same recipients, the same subject, the same text (within a few edited words)
 * and a send time after the draft was written, so a repeat of an older email is not mistaken for
 * this one.
 */

const SEARCH_TOOL_NAME = 'gmail_search_mail'
/** Sent threads read per account and draft. The newest are the likely match. */
const MAX_THREADS = 5
/** The whole check, over every draft on the card. A slow Gmail must not hold the card up. */
const CHECK_TIMEOUT_MS = 10_000
/** Share of the draft's distinct words that must be in the sent text. Tolerates a few edits. */
const BODY_COVERAGE = 0.85
/** A draft with fewer distinct words than this is too short to tell from another by its text. */
const MIN_BODY_WORDS = 5

export interface DraftEmail {
	to: string[]
	subject: string
	body: string
	/** When the draft was written. Mail sent before this cannot be the draft sent by hand. */
	createdAt: Date
}

export interface SentMatch {
	threadId: string
	sentAt: string | null
	/** The Gmail address the message was sent from. */
	account: string | null
}

export type SentLookup = (
	db: Database,
	question: { workspaceId: string; actorId: string; draft: DraftEmail },
) => Promise<SentMatch | null>

const EMAIL_RE = /[^\s<>,;"'()]+@[^\s<>,;"'()]+\.[^\s<>,;"'()]+/g

/** Every address in a header or a draft's To field, lower case. */
export function addressesOf(value: string): string[] {
	return [...new Set((value.match(EMAIL_RE) ?? []).map((a) => a.toLowerCase()))]
}

/** A subject without reply or forward prefixes, case or spacing. */
export function normalizeSubject(subject: string): string {
	let s = subject.trim().toLowerCase()
	for (;;) {
		const next = s.replace(/^(re|fwd?|sv|vs|aw)\s*:\s*/, '')
		if (next === s) break
		s = next
	}
	return s.replace(/\s+/g, ' ')
}

function wordsOf(text: string): Set<string> {
	return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
}

/** True when nearly every word of the draft is in the sent text, so a lightly edited copy counts. */
export function bodyMatches(draftBody: string, sentBody: string): boolean {
	const draft = wordsOf(draftBody)
	if (draft.size < MIN_BODY_WORDS) return false
	const sent = wordsOf(sentBody)
	let found = 0
	for (const word of draft) if (sent.has(word)) found++
	return found / draft.size >= BODY_COVERAGE
}

/** Whether one message of a thread is the draft, sent by hand. */
export function isSentCopyOf(draft: DraftEmail, message: GmailThreadMessage): boolean {
	if (!message.labels.includes('Sent')) return false
	const sentAt = message.date ? new Date(message.date) : null
	if (!sentAt || Number.isNaN(sentAt.getTime()) || sentAt < draft.createdAt) return false
	if (draft.to.length === 0) return false
	const recipients = new Set([...addressesOf(message.to), ...addressesOf(message.cc)])
	if (!draft.to.every((address) => recipients.has(address))) return false
	if (normalizeSubject(message.subject) !== normalizeSubject(draft.subject)) return false
	return bodyMatches(draft.body, message.body)
}

/** The real lookup: the Sent folder of each Gmail account the asking agent may read. */
export const lookUpSentMessage: SentLookup = async (db, { workspaceId, actorId, draft }) => {
	const first = draft.to[0]
	if (!first || !/^[^\s"']+$/.test(first)) return null
	const query = `in:sent to:${first} after:${Math.floor(draft.createdAt.getTime() / 1000)}`
	for (const row of await listActiveIntegrationRows(db, workspaceId, 'gmail')) {
		const access = await resolveEffectiveLevel(db, workspaceId, row.id, actorId, SEARCH_TOOL_NAME)
		if (!access || !canRead(access)) continue
		try {
			// Read through Keychain like every other mail read, so it is gated and audited.
			await getCredential(db, workspaceId, row.id, readContextFor(actorId, 'gmail:read-mail'))
			const accessToken = await new TokenManager().getValidToken(db, row.id, getProvider('gmail'))
			const found = await searchThreads(accessToken, { query, maxResults: MAX_THREADS })
			for (const thread of found.threads) {
				const detail = await readThread(accessToken, thread.thread_id)
				const message = detail.messages.find((m) => isSentCopyOf(draft, m))
				if (message) {
					return { threadId: detail.thread_id, sentAt: message.date, account: row.externalId }
				}
			}
		} catch (err) {
			logger.warn('Sent folder check skipped one account', {
				workspaceId,
				error: err instanceof Error ? err.message : String(err),
			})
		}
	}
	return null
}

/** The saved objects a card carries as drafts. */
function draftObjectIds(decision: CommentDecision): string[] {
	const drafts = [...(decision.draft ? [decision.draft] : []), ...(decision.drafts ?? [])]
	return [...new Set(drafts.map((d) => d.object_id).filter((id): id is string => !!id))]
}

const asString = (value: unknown): string => (typeof value === 'string' ? value : '')

export interface AlreadySentDraft {
	objectId: string
	title: string
	match: SentMatch
}

/**
 * Marks every email draft on the card that is already in Sent as sent, and returns them. Drafts
 * that are not email objects, are already closed, or have no match are left alone. Never throws:
 * a failure means "not found", so the card is posted as before.
 */
export async function settleDraftsAlreadySent(
	db: Database,
	input: { workspaceId: string; actorId: string; decision: CommentDecision },
	lookup: SentLookup = lookUpSentMessage,
): Promise<AlreadySentDraft[]> {
	const ids = draftObjectIds(input.decision)
	if (ids.length === 0) return []
	// Promise.race does not cancel the losing lookup. Once the timeout has let the card through, the
	// lookup must not mark a draft sent any more, or the card would offer an email already delivered.
	let abandoned = false
	const settled: AlreadySentDraft[] = []
	const work = async (): Promise<AlreadySentDraft[]> => {
		const rows = await db
			.select({
				id: objects.id,
				type: objects.type,
				status: objects.status,
				title: objects.title,
				content: objects.content,
				metadata: objects.metadata,
				createdAt: objects.createdAt,
			})
			.from(objects)
			.where(and(eq(objects.workspaceId, input.workspaceId), inArray(objects.id, ids)))
		for (const row of rows) {
			if (abandoned) break
			const metadata = (row.metadata ?? {}) as Record<string, unknown>
			if (asString(metadata.kind) !== 'email') continue
			if (CLOSED_OBJECT_STATUSES.includes(row.status ?? '')) continue
			// Without a written time the send time cannot be compared, so it is not guessed.
			if (!row.createdAt) continue
			const match = await lookup(db, {
				workspaceId: input.workspaceId,
				actorId: input.actorId,
				draft: {
					to: addressesOf(asString(metadata.to)),
					subject: asString(metadata.subject),
					body: row.content ?? '',
					createdAt: row.createdAt,
				},
			})
			if (!match || abandoned) continue
			const closure = await recordSendOutcome(db, {
				workspaceId: input.workspaceId,
				actorId: input.actorId,
				target: { id: row.id, type: row.type, status: row.status ?? undefined },
				provider: 'gmail',
				data: {
					already_sent: true,
					thread_id: match.threadId,
					sent_at: match.sentAt,
					account: match.account,
				},
			})
			// If the record failed the draft would still look unsent, so the card is not refused for it.
			if (closure.delivered) settled.push({ objectId: row.id, title: row.title ?? '', match })
		}
		return settled
	}
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			work(),
			new Promise<AlreadySentDraft[]>((resolve) => {
				timer = setTimeout(() => {
					abandoned = true
					// Drafts already marked sent before the timeout still count: the card must not offer them.
					resolve([...settled])
				}, CHECK_TIMEOUT_MS)
			}),
		])
	} catch (err) {
		logger.warn('Sent folder check failed, the card is posted as before', {
			workspaceId: input.workspaceId,
			error: err instanceof Error ? err.message : String(err),
		})
		return []
	} finally {
		clearTimeout(timer)
	}
}

/** What the agent is told when its card named emails that had already gone out. */
export function alreadySentMessage(settled: AlreadySentDraft[]): string {
	const list = settled.map((s) => `"${s.title}" (sent ${s.match.sentAt ?? 'earlier'})`).join(', ')
	return `${settled.length === 1 ? 'An email' : `${settled.length} emails`} on this card ${settled.length === 1 ? 'was' : 'were'} already sent from the Sent folder: ${list}. ${settled.length === 1 ? 'It is' : 'They are'} marked sent and need no approval. Post the card again with the emails that are left, or no card if there are none. Nothing was sent.`
}
