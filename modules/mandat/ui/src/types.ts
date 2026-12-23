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

export interface MandatSnapshot {
	v: 1
	canEdit: boolean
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

export type RungAnswer = { ok: true } | { ok: false; reason?: string }

/** A flat object of host strings. A missing key renders the key name, never a guess. */
export type MandatStrings = Record<string, string>
