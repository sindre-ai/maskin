import {
	type Grant,
	type GrantContext,
	grantsFromToday,
	levelOfRung,
	rungOfLevel,
	viewGrants,
} from '@mandat/api'
import { decideAction } from './decide'
import type { ActionDescription, GateDecision, GroupLevel, MandateRowInput } from './types'

/**
 * The check that moving today's levels and rows into capability grants changes no answer. It sits
 * in the host because it runs the host's decision (decideAction); the grants come from @mandat/api.
 */

/**
 * The decision for one action, read through the grants: the rows come from the grants view and the
 * level from the agent's own rung where there is one. A tool in no group keeps its placement (that
 * is where a tool sits, not a rung). With no grant for the capability it is decideAction on today's
 * inputs, step for step.
 */
export function decideByGrants(
	description: ActionDescription,
	oldRows: readonly MandateRowInput[],
	oldLevel: GroupLevel,
	grants: readonly Grant[],
	context: GrantContext = {},
): GateDecision {
	const view = viewGrants(description.agentId, description.kind, grants, oldRows, context)
	const level = view.own && oldLevel !== 'unplaced' ? levelOfRung(view.own) : oldLevel
	return decideAction(description, view.rows, level)
}

/**
 * For one action: writes today's level and rows as grants, asks the grants lookup, and compares the
 * outcome and the row it names with the old gate. Pure: it reads no database.
 */
export function grantsAgreeWithToday(
	description: ActionDescription,
	rows: readonly MandateRowInput[],
	level: GroupLevel,
): boolean {
	const grants = grantsFromToday({
		agentId: description.agentId,
		capability: description.kind,
		own: rungOfLevel(level),
		rows,
		ownId: 'own',
	})
	const old = decideAction(description, rows, level)
	const viaGrants = decideByGrants(description, rows, level, grants)
	return old.outcome === viaGrants.outcome && old.inputs.rowId === viaGrants.inputs.rowId
}
