import type { Database } from '@maskin/db'
import { chargeLookup } from '../lookup-billing'

/**
 * The per-call debit seam the lookup service calls. The real debit is chargeLookup in
 * lookup-billing.ts: one row per call id, an atomic check and debit under the workspace lock, the
 * order of use. This file only adapts it to the shape the service wants.
 */

export type LookupCall = 'find_firms' | 'get_firm'

export interface LookupCharge {
	workspaceId: string
	actorId: string
	sessionId?: string | null
	call: LookupCall
	/** Stable per call, so a retry of the same call is charged once. */
	callId: string
	/**
	 * Set only for a person who reached the lookup through a connected Claude or ChatGPT client:
	 * it turns the free allowance on. Left out for agents already in a workspace.
	 */
	freeAllowanceEmail?: string | null
}

export type LookupChargeResult =
	| { ok: true }
	/** Out of allowance: plain words and one link, no kroner and no token counts. */
	| { ok: false; message: string }

export interface LookupDebit {
	charge(charge: LookupCharge): Promise<LookupChargeResult>
}

/**
 * The debit wired for the routes. The free allowance (keyed on a verified email) is drawn only
 * when the charge carries freeAllowanceEmail, which the route sets for a connected Claude or
 * ChatGPT client and never for an agent inside a workspace. A repeated call id is answered as
 * allowed and not charged again.
 */
export function createLookupDebit(db: Database): LookupDebit {
	return {
		async charge({ workspaceId, actorId, sessionId, call, callId, freeAllowanceEmail }) {
			const result = await chargeLookup({
				db,
				workspaceId,
				actorId,
				sessionId,
				callId,
				callName: call,
				freeAllowanceEmail,
			})
			return result.status === 'out_of_allowance'
				? { ok: false, message: result.message }
				: { ok: true }
		},
	}
}
