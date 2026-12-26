import type {
	FloorId,
	GateOutcome,
	MandateAudience,
	MandateInitiator,
	MandateSource,
	MandateTier,
} from '@maskin/shared'

/**
 * The level of the tool group an action belongs to, from the access levels:
 *   read      never writes; nothing lifts it
 *   draft     a person approves the exact text first
 *   full      acts alone
 *   unplaced  a write tool in no group: it asks, a rule this layer writes itself
 *   null      nothing permits the action (no group, no code default): the gate refuses it, or asks
 *             where a person can approve the exact text
 */
export type GroupLevel = 'read' | 'draft' | 'full' | 'unplaced' | null

/** One row of the mandates table, as the decision reads it. */
export interface MandateRowInput {
	id: string
	/** null = every agent in the workspace. */
	agentId: string | null
	kind: string
	/** null = every audience. */
	audience: MandateAudience | null
	/** null = whoever started the run. A named initiator makes the row apply to that one only. */
	initiator: MandateInitiator | null
	tier: MandateTier
	/** Above this amount the row asks. */
	maxAmount?: number | null
	/** From this many actions of the kind today the row asks. */
	maxPerDay?: number | null
	source: MandateSource
}

/**
 * The colour of the decisions linked to an action, from Protokol decision pages: the strictest of
 * them. none = no page, or nothing readable. Only ever tightens the answer, never loosens it.
 */
export type DecisionColour = 'green' | 'amber' | 'red' | 'none'

/**
 * What the gate knows about one action, computed from records and never from the agent.
 * The decision is a function of this, the rows and the level, shared by the real gate and the
 * replay of a recorded decision.
 */
export interface ActionDescription {
	agentId: string
	/** The send kind or tool kind the rows are keyed on. */
	kind: string
	/** false = the action only reads. Reads never reach the gate; they are allowed here. */
	write: boolean
	audience: MandateAudience
	initiator: MandateInitiator
	/**
	 * An object this very session created, not yet sent, shared or posted, and an edit or delete of
	 * it. Known from the link written at creation, never from what the agent says.
	 */
	ownWork: boolean
	/** The hard floor the action falls on, from detectFloor. null = none. */
	floor: FloorId | null
	/** true when the call carries a saved draft object, which is the only path that can be held. */
	viaDraft: boolean
	/** true when a person can approve the exact text (a draft object or a send with text). */
	approvalPath: boolean
	/** The amount the action moves or quotes, when it has one. */
	amount?: number | null
	/** How many actions of this kind the agent already did today. */
	volumeToday?: number
	/**
	 * The strictest colour among the decision pages that inform the object being acted on, read
	 * from records and never from what the agent says. Left out (undefined) when the colour flag is
	 * off for the workspace, and then the gate ignores colour. Red raises Allow and Check to Ask,
	 * amber raises Allow to Check, green changes nothing, and a Refuse or a floor is never moved.
	 */
	decisionColour?: DecisionColour
	/** The page that gave that colour, so the cause can name it. null when the colour is none. */
	decisionColourPageId?: string | null
}

export type DecisionCause =
	| { source: 'read'; level: 'read' }
	| { source: 'floor'; floorId: FloorId }
	| { source: 'own_work' }
	| { source: 'direct_call'; tier: MandateTier; rowId: string }
	| { source: 'row'; rowId: string; tier: MandateTier; limit?: 'amount' | 'volume' }
	| { source: 'level'; level: 'draft' | 'full' }
	| {
			source: 'colour'
			colour: 'amber' | 'red'
			pageId: string | null
			/** The row that applied before colour, kept so a send it allowed is still held for the window. */
			rowId?: string
			tier?: MandateTier
	  }
	| { source: 'unplaced' }
	| { source: 'no_rule' }
	| { source: 'not_a_write' }

/** The inputs the gate used, stored with each decision so a replay never guesses. */
export interface DecisionInputs {
	rowId: string | null
	level: GroupLevel
	floorId: FloorId | null
	ownWork: boolean
	initiator: MandateInitiator
	/** Set only when the description carried a colour, so earlier records read as they were. */
	decisionColour?: DecisionColour
	decisionColourPageId?: string | null
}

export interface GateDecision {
	outcome: GateOutcome
	cause: DecisionCause
	inputs: DecisionInputs
}
