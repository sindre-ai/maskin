/**
 * The per-call debit seam. Task "Charge each lookup once, per call" owns the real thing: one row
 * per call id, an atomic check and debit under the workspace lock, the free allowance, the order
 * of use. This file is only the shape the lookup service calls, so that task can fill it in
 * without touching the lookups.
 *
 * Until that task lands, the wired debit allows the call and records nothing. That is safe only
 * because the lookups are offered to workspace members' agents and nobody else, and no outsider
 * can reach them. It must be replaced before any lookup is offered to an outsider.
 */

export type LookupCall = 'find_firms' | 'get_firm'

export interface LookupCharge {
	workspaceId: string
	actorId: string
	call: LookupCall
	/** Stable per call, so a retry of the same call is charged once. */
	callId: string
}

export type LookupChargeResult =
	| { ok: true }
	/** Out of allowance: plain words and one link, no kroner and no token counts. */
	| { ok: false; message: string }

export interface LookupDebit {
	charge(charge: LookupCharge): Promise<LookupChargeResult>
}

/** The debit wired today: allows every call, charges nothing. See the note above. */
export const passThroughDebit: LookupDebit = {
	async charge() {
		return { ok: true }
	},
}
