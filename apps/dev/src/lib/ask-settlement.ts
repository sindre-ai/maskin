import type { Database } from '@maskin/db'
import { actors, objects } from '@maskin/db/schema'
import { type CommentDecision, MANDATE_TIER_LABELS, isSendPermissionKind } from '@maskin/shared'
import { and, eq, inArray } from 'drizzle-orm'
import { deriveAudience } from './mandates/audience'
import { decideAction } from './mandates/decide'
import { detectFloor } from './mandates/floors'
import { loadMandateRows } from './mandates/rows'
import { emailAudienceFacts, levelForMode } from './mandates/send-rules'
import type { ActionDescription } from './mandates/types'
import { resolveSendMode } from './send-permissions'

/**
 * The settle order for an ask (bet "Mandates, autonomy and trace for every actor", spec section 7).
 *
 * A rule in the table settles first, then the checker or the owning agent, and a person only when
 * the action sits outside the rules or on a floor. This is where the card tool enforces it: a
 * decision card addressed to a person is refused when something earlier in the order could have
 * settled it, and the refusal says what.
 *
 * Two things never go through here and are never refused:
 *  - an exception card (a failure or a hard floor): no rule may settle those;
 *  - a card that asks to send, which the checker can never settle. Its verdict is only recorded
 *    (spec section 5b.1), so a checker answer is dropped for such a card and a person is still asked.
 *
 * The lookup below reads the mandates table. It settles only what it can establish from records:
 * a card whose draft is a saved object of a send kind, on a row that is Do and tell or Check then
 * do, with no hard floor on the text and the audience, and no limit on the row it cannot measure.
 * Anything it cannot establish is not settled, so a person is still asked.
 */

export type SettledBy = 'rule' | 'checker' | 'owner_agent'

export interface SettlingRule {
	settledBy: SettledBy
	/** Plain words naming the row or the agent, shown to the asking agent in the refusal. */
	summary: string
}

export interface SettleQuestion {
	workspaceId: string
	/** The agent posting the card. */
	askerId: string
	objectId: string
	objectType: string
	decision: CommentDecision
}

export type SettleLookup = (db: Database, question: SettleQuestion) => Promise<SettlingRule | null>

/** The draft object a card carries, when it carries exactly one saved object. */
function draftObjectId(decision: CommentDecision): string | null {
	if (decision.draft?.object_id && !decision.drafts?.length) return decision.draft.object_id
	if (!decision.draft && decision.drafts?.length === 1) return decision.drafts[0]?.object_id ?? null
	return null
}

const asString = (value: unknown): string => (typeof value === 'string' ? value : '')

/**
 * The row that settles this card, or null. Read now on every card, never cached. The audience is
 * computed from records (an email goes to members or known contacts, else first contact), never
 * from the card's words. A hard floor (first contact, price, an unreadable text) is never settled.
 */
export const lookUpSettlingRule: SettleLookup = async (db, question) => {
	const objectId = draftObjectId(question.decision)
	if (!objectId) return null
	const [draft] = await db
		.select({ content: objects.content, metadata: objects.metadata })
		.from(objects)
		.where(and(eq(objects.id, objectId), eq(objects.workspaceId, question.workspaceId)))
		.limit(1)
	if (!draft) return null
	const metadata = (draft.metadata ?? {}) as Record<string, unknown>
	const kind = asString(metadata.kind)
	if (!isSendPermissionKind(kind)) return null

	const recipients = asString(metadata.to)
		.split(',')
		.map((part) => part.match(/<([^<>]+)>/)?.[1] ?? part)
		.map((part) => part.trim())
		.filter(Boolean)
	const audience = deriveAudience(
		kind === 'email' || kind === 'agent_email'
			? await emailAudienceFacts(db, question.workspaceId, recipients)
			: undefined,
	)
	const text = `${asString(metadata.subject)}\n${draft.content ?? ''}`
	const description: ActionDescription = {
		agentId: question.askerId,
		kind,
		write: true,
		audience,
		initiator: 'unknown',
		ownWork: false,
		floor: detectFloor({ write: true, kind, audience, isSend: true, text }),
		viaDraft: true,
		approvalPath: true,
	}
	if (description.floor) return null

	// The agent's send setting is read now and counts first: a row can only tighten it, so a Deny
	// never settles, an Ask first setting is settled only by a Check then do row (the owner's
	// standing approval), and a Do and tell row settles only on Always allow. This is the same
	// decision the send routes use, so a card and a direct send cannot disagree.
	const { mode } = await resolveSendMode(db, {
		workspaceId: question.workspaceId,
		agentId: question.askerId,
		kind,
	})
	if (mode === 'deny') return null
	const rows = await loadMandateRows(db, question.workspaceId)
	const decision = decideAction(description, rows, levelForMode(mode))
	if (decision.cause.source !== 'row') return null
	if (decision.outcome !== 'allow' && decision.outcome !== 'check') return null
	const row = rows.find((r) => r.id === decision.inputs.rowId)
	if (!row) return null
	// A limit on the row (an amount, a volume per day) cannot be measured from a card: a person decides.
	if (row.maxAmount != null || row.maxPerDay != null) return null
	return {
		settledBy: 'rule',
		summary: `the ${MANDATE_TIER_LABELS[row.tier]} rule for this kind of send`,
	}
}

/** True when a card asks a person to send something, so only a person (or a rule row) may say yes. */
export function asksToSend(decision: CommentDecision): boolean {
	if (decision.draft || decision.drafts?.length) return true
	return decision.options.some((option) => option.destructive)
}

/** The kind a card carries. A card posted without one is a decision. */
export function kindOf(decision: Pick<CommentDecision, 'kind'>): 'decision' | 'exception' {
	return decision.kind ?? 'decision'
}

/** Of the mentioned actors, the ones that are people. A card with none reaches no person. */
async function mentionedPeople(db: Database, mentions: string[]): Promise<string[]> {
	if (mentions.length === 0) return []
	const rows = await db
		.select({ id: actors.id })
		.from(actors)
		.where(and(inArray(actors.id, mentions), eq(actors.type, 'human')))
	return rows.map((row) => row.id)
}

export type SettleCheck = { refuse: false } | { refuse: true; message: string; rule: SettlingRule }

/**
 * Whether a card for a person is allowed. `lookup` is a parameter so the order can be tested before
 * task 1 supplies the real table.
 */
export async function checkCardAgainstRules(
	db: Database,
	input: SettleQuestion & { mentions: string[] },
	lookup: SettleLookup = lookUpSettlingRule,
): Promise<SettleCheck> {
	if (kindOf(input.decision) === 'exception') return { refuse: false }
	if ((await mentionedPeople(db, input.mentions)).length === 0) return { refuse: false }

	const rule = await lookup(db, input)
	if (!rule) return { refuse: false }
	// The checker never settles an ask on a send: its verdict is recorded, a person still answers.
	if (rule.settledBy === 'checker' && asksToSend(input.decision)) return { refuse: false }

	return { refuse: true, rule, message: settledMessage(rule) }
}

export function settledMessage(rule: SettlingRule): string {
	const who =
		rule.settledBy === 'rule'
			? 'a rule'
			: rule.settledBy === 'checker'
				? 'the checker'
				: 'the agent that owns this'
	return `No person needs to answer this: ${who} settles it (${rule.summary}). Act on that, then comment on the object saying what you did. If this is a failure or a hard floor, post the card again with kind set to exception.`
}
