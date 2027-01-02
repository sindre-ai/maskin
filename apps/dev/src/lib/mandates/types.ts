import type { ProtectionId } from '@mandat/api'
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
	/** The action types the row covers. null or missing covers every type. Any other type asks. */
	actionTypes?: string[] | null
	/** The row holds its sends until the next digest (24 hours at most) instead of 15 minutes. */
	holdUntilDigest?: boolean
	source: MandateSource
}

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
	 * The type of the action (create, update, send, post, delete, ...), read from the server's own
	 * record of the call and never from the agent. Missing when the door cannot tell.
	 */
	actionType?: string | null
}

/** Which limit of a row an action went over. */
export type RowLimit = 'amount' | 'volume' | 'action_type'

export type DecisionCause =
	| { source: 'read'; level: 'read' }
	| { source: 'floor'; floorId: FloorId }
	| { source: 'own_work' }
	| { source: 'direct_call'; tier: MandateTier; rowId: string }
	| {
			source: 'row'
			rowId: string
			tier: MandateTier
			limit?: RowLimit
			/** Whose row decided: one named agent's own setting, or a rule for every agent. */
			scope: 'agent' | 'all_agents'
	  }
	| { source: 'level'; level: 'draft' | 'full' }
	| { source: 'unplaced' }
	| { source: 'no_rule' }
	| { source: 'not_a_write' }
	/** A new protection of the one resolver lowered the answer (stop, outside content, caps). */
	| { source: 'protection'; protection: ProtectionId }
	/** The flow the session runs in is in pilot, so an outbound call waits for a person. */
	| { source: 'flow_stage' }
	/** A rule built into one tool or provider refused it (a send that needs approval, a locked period). */
	| { source: 'tool_rule'; code: string }

/** The inputs the gate used, stored with each decision so a replay never guesses. */
export interface DecisionInputs {
	rowId: string | null
	level: GroupLevel
	floorId: FloorId | null
	ownWork: boolean
	initiator: MandateInitiator
}

export interface GateDecision {
	outcome: GateOutcome
	cause: DecisionCause
	inputs: DecisionInputs
}
