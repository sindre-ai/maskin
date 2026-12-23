import { randomUUID } from 'node:crypto'
import type { LookupCall, LookupDebit } from './debit'
import type { FirmDetail, FirmPage, FirmRecord, FirmSearch, Prov, RegisterAdapter } from './types'

export const MAX_PAGE_SIZE = 50

export type FirmFindResult = {
	firms: Array<FirmRecord & { contactable: true }>
	/** Matches for the whole search. Protected and unknown firms are not counted. */
	total: number
	page: number
	page_size: number
}

export type FirmReadResult = FirmDetail & {
	/** Always true here: the register states the firm is NOT advertising protected. */
	contactable: true
}

/**
 * What a firm read returns for a firm that is advertising protected, or where the register is
 * silent or conflicting on the flag. Nothing but the register number, the flag and the date read,
 * plus a plain line. No name, phone, email, address or owners (CVR data use rule).
 */
export type FirmWithheld = {
	withheld: true
	contactable: false
	cvr_number: Prov<string>
	advertising_protected: Prov<boolean>
	read_on: string
	message: string
}

export const WITHHELD_MESSAGE =
	'Details withheld: this firm is advertising protected, or the register does not say it is not.'

export class LookupRefused extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'LookupRefused'
	}
}

/** True only when the register stated that the firm has no advertising protection. */
export function isContactable(firm: Pick<FirmRecord, 'advertising_protected'>): boolean {
	const flag = firm.advertising_protected
	return flag.confidence === 'stated' && flag.value === false
}

export interface LookupContext {
	workspaceId: string
	actorId: string
	sessionId?: string | null
	callId?: string
	/** See LookupCharge.freeAllowanceEmail. */
	freeAllowanceEmail?: string | null
}

export function createFirmLookupService(deps: { adapter: RegisterAdapter; debit: LookupDebit }) {
	async function charged<T>(call: LookupCall, ctx: LookupContext, run: () => Promise<T>) {
		const result = await deps.debit.charge({
			workspaceId: ctx.workspaceId,
			actorId: ctx.actorId,
			sessionId: ctx.sessionId,
			call,
			callId: ctx.callId ?? randomUUID(),
			freeAllowanceEmail: ctx.freeAllowanceEmail,
		})
		if (!result.ok) throw new LookupRefused(result.message)
		return run()
	}

	return {
		/**
		 * Firms that fit. Protected and unknown firms are left out by the adapter before paging
		 * (so total is right), and checked again here: a firm that is not stated unprotected is
		 * dropped even if an adapter lets it through.
		 */
		findFirms(
			search: Omit<FirmSearch, 'only_not_advertising_protected'>,
			ctx: LookupContext,
		): Promise<FirmFindResult> {
			return charged('find_firms', ctx, async () => {
				const page: FirmPage = await deps.adapter.findFirms({
					...search,
					only_not_advertising_protected: true,
				})
				const firms = page.firms
					.filter(isContactable)
					.map((f) => ({ ...f, contactable: true as const }))
				return { firms, total: page.total, page: search.page, page_size: search.page_size }
			})
		},
		/**
		 * One firm. A firm that is not stated unprotected comes back as FirmWithheld: only the
		 * register number, the flag, the date read and a plain line. The rest is dropped here, so
		 * an adapter that returns full detail for a protected firm cannot leak it.
		 */
		getFirm(cvrNumber: string, ctx: LookupContext): Promise<FirmReadResult | FirmWithheld | null> {
			return charged('get_firm', ctx, async () => {
				const firm = await deps.adapter.getFirm(cvrNumber)
				if (!firm) return null
				if (!isContactable(firm)) {
					return {
						withheld: true as const,
						contactable: false as const,
						cvr_number: firm.cvr_number,
						advertising_protected: firm.advertising_protected,
						read_on: firm.advertising_protected.fetched_on,
						message: WITHHELD_MESSAGE,
					}
				}
				return { ...firm, contactable: true as const }
			})
		},
	}
}

export type FirmLookupService = ReturnType<typeof createFirmLookupService>
