import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import type { CommentDecision } from '@maskin/shared'
import { and, eq, inArray } from 'drizzle-orm'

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
 * The rules table is task 1 of the bet ("Put rules in the send gate"). Until it lands the lookup
 * below finds nothing, so no card is refused and nothing tightens. Task 1 replaces
 * `lookUpSettlingRule` with a read of its table and keeps the rest of this file as it is.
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

/** Task 1 fills this in. Until its table exists no rule settles anything. */
export const lookUpSettlingRule: SettleLookup = async () => null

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
