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

/** What a tool does, in one word. */
export type ToolTag = 'read' | 'change' | 'send' | 'spend' | 'delete'

export interface MandatTool {
	name: string
	tag: ToolTag
	/** The key of the group the tool is in, or null when it follows the thing's rung. */
	group: string | null
}

export interface MandatToolGroup {
	key: string
	label: string
}

export interface MandatThing {
	id: string
	name: string
	/** The rungs a person may pick on this thing. */
	only: Rung[]
	/** The thing also holds levels for single action groups, which this page does not edit. */
	hasGroupLevels: boolean
	/** The tools the host names for this thing. Missing or empty: the page says none are listed. */
	tools?: MandatTool[]
	groups?: MandatToolGroup[]
}

/** One rule that narrows a grant. Scope is a word the host strings can name; caps are numbers. */
export interface MandatLimit {
	rung: Rung
	audience: string | null
	initiator: string | null
	maxAmount: number | null
	maxPerDay: number | null
}

export interface MandatGrant {
	agent: string
	thing: string
	rung: Rung
	/** How many rules narrow this grant (a cap, an audience, who started the run). */
	narrowedBy: number
	/** The rung of a group of tools for this agent, where the host holds one. Others follow rung. */
	groupRungs?: Record<string, Rung>
	limits?: MandatLimit[]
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
