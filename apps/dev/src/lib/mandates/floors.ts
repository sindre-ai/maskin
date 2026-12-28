import type { FloorId, MandateAudience } from '@maskin/shared'
import { financeWriteFloor, isFinanceProvider } from './finance-tools'
import { detectPrice } from './price'

/**
 * The hard floors, in code. Nothing here reads a setting: no row, group level, standing approval,
 * earned rule, chat Allow, flow status, mode, checker pass or window release changes the answer.
 * The Editor can raise a call to a floor, never lower it.
 *
 * The one exception is a LinkedIn connection request sent at Full. Its caller says so with
 * firstContactWaived (see evaluateSendRules): the owner set that group to Full, which is the choice to
 * send invitations without a person on each note. It lifts the first contact floor for that kind only.
 * The price floor, the rows and every other floor still apply.
 */

/**
 * Tools that change who can do what or which credentials exist, by exact name. A starter list,
 * placed here so a change to it is a code change; the CTO owns additions.
 */
export const ACCESS_CHANGE_TOOLS: ReadonlySet<string> = new Set([
	'update_integration_access',
	'connect_integration',
	'disconnect_integration',
	'add_mcp_server',
])

export interface FloorInput {
	/** The provider of an integration tool, when the action is one. */
	provider?: string | null
	tool?: string | null
	args?: unknown
	/** false = the action only reads. A read never reaches a floor. */
	write: boolean
	/** The send kind or tool kind. */
	kind?: string | null
	audience: MandateAudience
	/** true when the action sends text to someone (so first contact and price apply). */
	isSend: boolean
	/**
	 * Skips the first contact floor, for a send whose kind the caller has established may go out
	 * without a person on the text. Never set it from a setting read here: the caller decides.
	 */
	firstContactWaived?: boolean
	/** The exact text of the send. null or empty counts as unknown, which counts as price. */
	text?: string | null
	/** An offer or an invoice object is linked to the draft. */
	offerOrInvoiceLinked?: boolean
	/** A delete that cannot be undone, of something that is not the session's own new work. */
	permanentDelete?: boolean
}

/**
 * The floor an action falls on, or null. First match wins, in this order: tool floors (access,
 * finance), permanent delete, first contact, price. A read is never on a floor.
 */
export function detectFloor(input: FloorInput): FloorId | null {
	if (!input.write) return null

	if (input.tool && ACCESS_CHANGE_TOOLS.has(input.tool)) return 'access_change'

	if (input.provider && input.tool && isFinanceProvider(input.provider)) {
		const finance = financeWriteFloor(input.provider, input.tool, input.args)
		if (finance) return finance
	}

	if (input.permanentDelete) return 'permanent_delete'

	if (input.isSend) {
		if (input.audience === 'first_contact' && !input.firstContactWaived) return 'first_contact'
		const price = detectPrice(input.text, { offerOrInvoiceLinked: input.offerOrInvoiceLinked })
		// Unknown counts as price: a text the gate cannot read is not let through.
		if (price !== 'none') return 'price'
	}
	return null
}

/** A delete is permanent when it is not reversible and is not the session's own new work. */
export function isPermanentDelete(params: {
	firstWord: string
	reversible: boolean
	ownWork: boolean
}): boolean {
	const isDelete = params.firstWord === 'delete' || params.firstWord === 'remove'
	return isDelete && !params.reversible && !params.ownWork
}
