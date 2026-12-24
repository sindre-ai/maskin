/**
 * The Mandat page's contract: JSON in, events out. The host supplies the snapshot, every visible
 * string and the answer to each change. The module reads nothing from the network or storage.
 */

export type Rung = 'off' | 'read' | 'ask' | 'check' | 'tell' | 'do'

export const RUNGS: readonly Rung[] = ['off', 'read', 'ask', 'check', 'tell', 'do']

export interface MandatAgent {
	id: string
	name: string
}

export interface MandatThing {
	id: string
	name: string
	/** The rungs a person may pick on this thing. */
	only: Rung[]
	/** The thing also holds levels for single action groups, which this page does not edit. */
	hasGroupLevels: boolean
}

export interface MandatGrant {
	agent: string
	thing: string
	rung: Rung
	/** How many rules narrow this grant (a cap, an audience, who started the run). */
	narrowedBy: number
}

export interface MandatFloor {
	id: string
	name: string
}

/** One Stop that is on now. agent null is the Stop of the whole workspace. */
export interface MandatStop {
	agent: string | null
	/** The person who pressed it, by name. Null when that person is gone. */
	by: string | null
	/** ISO time of the press. */
	at: string
}

export interface MandatSnapshot {
	v: 1
	canEdit: boolean
	/** Every Stop that has not been resumed. A host that has no Stop leaves it out. */
	stops?: MandatStop[]
	agents: MandatAgent[]
	things: MandatThing[]
	grants: MandatGrant[]
	floors: MandatFloor[]
}

/** One tap on a rung. The host saves it and answers. */
export interface RungChange {
	requestId: string
	agent: string
	thing: string
	from: Rung
	to: Rung
	via: 'sheet'
}

/** One switch of a new protection. The host formats the date, the module never reads a clock. */
export interface MandatProtection {
	id: string
	mode: 'shadow' | 'on'
	/** Calls in the last 30 days the protection would have stopped. */
	wouldHaveStopped: number
	/** The decide-by date, already written for the reader. Null when none is set yet. */
	decideByLabel: string | null
	/** On from day one: there is no switch back. */
	locked: boolean
}

/** One flip of a switch. The host saves it and answers. */
export interface ProtectionChange {
	protection: string
	to: 'shadow' | 'on'
}

export type RungAnswer = { ok: true } | { ok: false; reason?: string }

/** A flat object of host strings. A missing key renders the key name, never a guess. */
export type MandatStrings = Record<string, string>

/** A rule's step. Ask holds for a person, the other two let the agent act. */
export type Tier = 'ask' | 'check_then_do' | 'do_and_tell'
export type Audience = 'internal' | 'existing_thread' | 'warm_contact' | 'first_contact' | 'public'
export type Initiator = 'person' | 'routine' | 'agent' | 'unknown'

/** One rule that narrows a capability: who it covers, to whom, who started the run, the caps. */
export interface WhoMayRule {
	id: string
	/** null covers every agent. */
	agentId: string | null
	agentName: string | null
	audience: Audience | null
	initiator: Initiator | null
	tier: Tier
	maxAmount: number | null
	maxPerDay: number | null
	/** The host's one sentence for the rule, the same words the For You card uses. */
	sentence: string
}

export interface WhoMayCapability {
	kind: string
	label: string
	tiers: Tier[]
	scopes: { audience: boolean; initiator: boolean }
	editable: boolean
	rules: WhoMayRule[]
}

export interface WhoMayData {
	v: 1
	canEdit: boolean
	thing: { id: string; name: string }
	agents: MandatAgent[]
	capabilities: WhoMayCapability[]
}

/** One tap on Save in the rule editor. The host saves it, and removes `replaces` if the scope moved. */
export interface RuleChange {
	requestId: string
	kind: string
	agentId: string | null
	audience: Audience | null
	initiator: Initiator | null
	tier: Tier
	maxAmount: number | null
	maxPerDay: number | null
	/** The rule being edited, when there is one. */
	replaces: string | null
	via: 'who_may'
}

export interface RuleRemoval {
	requestId: string
	id: string
	kind: string
	via: 'who_may'
}

/** One call waiting for a person: the card an outside host shows. The text is the card in plain words. */
export interface MandatHold {
	id: string
	agent: string
	tool: string
	text: string
	at: string
}

/**
 * One tap on a card. The host sends requestId as the idempotency key, so a retry answers once, and
 * checks again on its server that this person may answer (and may make a call automatic).
 */
export interface HoldAnswer {
	requestId: string
	hold: string
	answer: 'approve' | 'reject'
	/** Approve only: this kind of call is automatic for the agent from now on. */
	makeAutomatic?: { to: 'tell' }
}
