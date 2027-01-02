import type { CapabilityGrantRung } from '@maskin/db/schema'
import { GRANT_RUNGS } from './grants'
import { useCaseCause } from './use-case'

/**
 * The pure part of the one resolver: the ceilings that sit on top of an agent's grant, in one
 * place. It reads no database and no clock. The host (apps/dev/src/lib/mandates/resolver.ts) loads
 * the facts, calls this, and applies the answer to the decision it already makes, so the hard
 * floors keep winning: a ceiling only ever lowers a rung, never raises one.
 *
 * Every protection here is new, so each starts in shadow (spec v3.1, 12.6): it does not enforce,
 * but it says "would have stopped" so the record and the page can count it. A person turns each on.
 */

/** What a call does, as a tag. Read is never stopped by a ceiling. */
export type CapabilityTag = 'read' | 'send' | 'change' | 'spend' | 'delete'

/** The new protections, in the order they are applied. */
export const PROTECTION_IDS = [
	'stopped',
	'outside_content',
	'handoff_cap',
	'daily_cap',
	'batch_hold',
	'person_only_changes',
] as const
export type ProtectionId = (typeof PROTECTION_IDS)[number]

export type ProtectionMode = 'shadow' | 'on'

/**
 * Daily count caps for a grant above Ask (ASSUMED defaults from the spec, 12.4). Kept here and
 * nowhere else, so the CTO can change them in one place. Spend keeps the amount caps on its row.
 */
export const DAILY_COUNT_CAPS: Readonly<Partial<Record<CapabilityTag, number>>> = {
	send: 20,
	change: 50,
	delete: 5,
}

/**
 * The default daily spend cap in kr (ASSUMED, no source found). A person picks none, 500 or 2000
 * per agent. Like the count caps, it lowers a call above Ask to Ask for the rest of the day.
 */
export const DAILY_SPEND_CAP_KR = 500

/**
 * What counts as a burst (ASSUMED: no measured effect of windows or auto-pause was found, so these
 * are starting values to change after a week of receipts). Past either line inside the window, an
 * agent pauses itself.
 */
export const BURST_WINDOW_MINUTES = 10
export const BURST_ACTIONS = 15
export const BURST_SPEND_KR = 2000
/** One new recipient domain is normal. This many new ones inside the window is not (ASSUMED). */
export const BURST_NEW_DOMAINS = 5

/** The words a person reads for why an agent paused itself, or null when nothing is a burst. */
export function burstReason(recent: { actions: number; spendKr: number }): string | null {
	if (recent.actions >= BURST_ACTIONS) {
		return `It did ${recent.actions} actions that leave the company or change something in ${BURST_WINDOW_MINUTES} minutes.`
	}
	if (recent.spendKr >= BURST_SPEND_KR) {
		return `It spent ${recent.spendKr} kr in ${BURST_WINDOW_MINUTES} minutes.`
	}
	return null
}

/** The words a person reads when an agent wrote to many domains it had never written to before. */
export function newDomainReason(newDomains: number): string | null {
	if (newDomains >= BURST_NEW_DOMAINS) {
		return `It wrote to ${newDomains} new recipient domains in ${BURST_WINDOW_MINUTES} minutes.`
	}
	return null
}

/** The per-agent daily caps a person may pick. A cap of null means no cap. */
export const SEND_CAP_CHOICES = [10, 20, 50] as const
export const SPEND_CAP_CHOICES_KR = [null, 500, 2000] as const

/** A person's caps for one agent. A field left out uses the default, null means no cap. */
export interface AgentCaps {
	send?: number | null
	spend?: number | null
}

/** A batch over this many items is held as one card (12.4). */
export const BATCH_HELD_OVER = 10

/** Days a protection may stay in shadow before the CTO and Sebastian decide (12.6). */
export const SHADOW_DECIDE_BY_DAYS = 30

/** The last day a protection that started in shadow on `startedAt` may stay there. */
export function decideByDate(startedAt: Date): Date {
	return new Date(startedAt.getTime() + SHADOW_DECIDE_BY_DAYS * 24 * 60 * 60 * 1000)
}

/** The count cap for a tag: the agent's own pick, else the default. Null means no cap. */
export function dailyCountCap(tag: CapabilityTag, caps?: AgentCaps): number | null | undefined {
	if (tag === 'send' && caps && caps.send !== undefined) return caps.send
	return DAILY_COUNT_CAPS[tag]
}

/** The spend cap in kr: the agent's own pick, else the default. Null means no cap. */
export function dailySpendCap(caps?: AgentCaps): number | null {
	return caps && caps.spend !== undefined ? caps.spend : DAILY_SPEND_CAP_KR
}

const rank = (rung: CapabilityGrantRung): number => GRANT_RUNGS.indexOf(rung)

/** The lower of two rungs. */
export function lowerRung(a: CapabilityGrantRung, b: CapabilityGrantRung): CapabilityGrantRung {
	return rank(a) <= rank(b) ? a : b
}

/**
 * The highest rung a session that started from content written outside the workspace may use
 * (12.1). Send is held at most to Check then do and change at most to Ask. Delete and spend are
 * refused: a direct tool call has no check, so Check then do cannot be honoured there and fails
 * closed (CTO, 23 Dec 17:06). A read is not limited.
 */
export function outsideContentCeiling(tag: CapabilityTag): CapabilityGrantRung {
	switch (tag) {
		case 'read':
			return 'do'
		case 'send':
			return 'check_then_do'
		case 'change':
			return 'ask'
		default:
			return 'off'
	}
}

export interface ProtectionFacts {
	tag: CapabilityTag
	/** The rung the grants and today's level give for this call, before any new protection. */
	rung: CapabilityGrantRung
	/** The agent or the whole workspace is paused. */
	stopped: boolean
	/**
	 * The call only saves a draft a person checks before anything goes out (a draft tool). A pause
	 * lets it through: it reads and prepares, it sends nothing. Left out, it is not a draft.
	 */
	draft?: boolean
	/** The session started from outside content, or from a session that did. */
	outsideContent: boolean
	/**
	 * The effective rung of the agent that started this session, for the same capability, after its
	 * own ceilings. Null when no agent started it, or the starter is not recorded.
	 */
	starterRung: CapabilityGrantRung | null
	/** Calls of this grant today before this one (items, not calls: a batch counts its items). */
	countToday: number
	/** How many items this call holds. 1 for a single call. */
	items: number
	/** The caps a person set for this agent. Left out, the defaults apply. */
	caps?: AgentCaps
	/** kr this agent spent today before this call, counted from the calls' own amounts. */
	spendToday?: number
	/** kr this call moves, read from its own arguments. Null or left out: the spend cap cannot trip on it. */
	amount?: number | null
}

export interface ProtectionEffect {
	id: ProtectionId
	/** The highest rung this protection allows for this call. */
	ceiling: CapabilityGrantRung
	/** true when the protection is on, false when it only counts (shadow). */
	enforced: boolean
	/** true when the ceiling is below the rung the call had. */
	lowers: boolean
}

export interface ProtectionResult {
	/** The rung after every enforced protection. */
	rung: CapabilityGrantRung
	/** Every protection that would lower the rung, enforced or not. */
	effects: ProtectionEffect[]
	/** The protections that would have stopped or lowered this call but are in shadow. */
	shadowed: ProtectionId[]
	/** The protections that lowered it. */
	enforced: ProtectionId[]
}

/**
 * Applies the new protections to one call. `modes` says which are on: a protection that is missing
 * from it counts as shadow. A protection that does not lower the rung leaves no effect, so the
 * record only names what mattered.
 */
export function applyProtections(
	facts: ProtectionFacts,
	modes: Partial<Record<ProtectionId, ProtectionMode>>,
): ProtectionResult {
	const effects: ProtectionEffect[] = []
	const add = (id: ProtectionId, ceiling: CapabilityGrantRung) => {
		const lowers = rank(ceiling) < rank(facts.rung)
		if (!lowers) return
		effects.push({ id, ceiling, enforced: modes[id] === 'on', lowers })
	}

	if (facts.tag !== 'read') {
		// Pause: every write, send, spend and delete is refused. Reads stay on, and so does saving a draft.
		if (facts.stopped && !facts.draft) add('stopped', 'off')
		if (facts.outsideContent) add('outside_content', outsideContentCeiling(facts.tag))
		// A session started by another agent cannot go above that agent's rung.
		if (facts.starterRung !== null) add('handoff_cap', facts.starterRung)
		// Above Ask, a grant has a daily count cap. At the cap the rung drops to Ask for the day.
		const cap = dailyCountCap(facts.tag, facts.caps)
		if (
			cap !== undefined &&
			cap !== null &&
			rank(facts.rung) > rank('ask') &&
			facts.countToday + facts.items > cap
		) {
			add('daily_cap', 'ask')
		}
		// Spend: the kr moved today, against the agent's spend cap. A call with no readable amount
		// adds nothing, as for a row's amount limit: the floors already ask for a spend.
		const spendCap = dailySpendCap(facts.caps)
		if (
			facts.tag === 'spend' &&
			spendCap !== null &&
			rank(facts.rung) > rank('ask') &&
			(facts.spendToday ?? 0) + (facts.amount ?? 0) > spendCap
		) {
			add('daily_cap', 'ask')
		}
		// One batch over the limit is held as one card, whatever the rung.
		if (facts.items > BATCH_HELD_OVER && rank(facts.rung) > rank('ask')) add('batch_hold', 'ask')
	}

	let rung = facts.rung
	for (const e of effects) if (e.enforced) rung = lowerRung(rung, e.ceiling)
	return {
		rung,
		effects,
		shadowed: effects.filter((e) => !e.enforced).map((e) => e.id),
		enforced: effects.filter((e) => e.enforced).map((e) => e.id),
	}
}

/**
 * The protections that switch on from day one because they cannot change what runs today (12.6):
 * a protection on things created after migration, and the person-only rule on grant changes when
 * its shadow count is zero. Stop is on from the moment a person presses it: it is a person's own
 * command, not a protection that could surprise anyone, so it is never in shadow.
 */
export function defaultModes(): Partial<Record<ProtectionId, ProtectionMode>> {
	return { stopped: 'on' }
}

/**
 * A grant a use case install wrote after the migration is enforced by every new protection from its
 * first call, whatever the workspace switch says (12.6). Read from the grant row: source starting,
 * cause set by the use-case install, set-at not before the migration start. No new column. With no
 * migration start known, the cause alone decides: only the install code writes it, and it came after.
 */
export function isUseCaseGrantFromFirstCall(
	grant: { source: string; cause: string | null; setAt: Date },
	migrationStart: Date | null,
): boolean {
	if (grant.source !== 'starting' || !grant.cause?.startsWith(useCaseCause(''))) return false
	return migrationStart === null || grant.setAt.getTime() >= migrationStart.getTime()
}

/** Every protection on. What a use-case grant gets from its first call, in place of the switches. */
export function allProtectionsOn(): Record<ProtectionId, ProtectionMode> {
	return Object.fromEntries(PROTECTION_IDS.map((id) => [id, 'on'])) as Record<
		ProtectionId,
		ProtectionMode
	>
}

/**
 * What a rung means for a call that has no draft and no check (a direct tool call), as the answer
 * the resolver gives. Off and Read refuse a write. Ask holds it for a person's card. Check then do
 * cannot be honoured with no check, so it is held too (stricter, never looser). Do and tell and Do
 * let it go on.
 */
export function directCallOutcome(rung: CapabilityGrantRung): 'refuse' | 'ask' | 'allow' {
	if (rung === 'off' || rung === 'read') return 'refuse'
	if (rung === 'ask' || rung === 'check_then_do') return 'ask'
	return 'allow'
}

/** The rung one outcome of today's decision stands for, so a ceiling can be compared with it. */
export function rungOfOutcome(outcome: 'allow' | 'check' | 'ask' | 'refuse'): CapabilityGrantRung {
	if (outcome === 'refuse') return 'off'
	if (outcome === 'ask') return 'ask'
	if (outcome === 'check') return 'check_then_do'
	return 'do'
}
