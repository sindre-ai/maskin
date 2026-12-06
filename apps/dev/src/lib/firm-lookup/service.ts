import { randomUUID } from 'node:crypto'
import type { LookupCall, LookupDebit } from './debit'
import type { FirmDetail, FirmPage, FirmRecord, FirmSearch, RegisterAdapter } from './types'

export const MAX_PAGE_SIZE = 50

export type FirmFindResult = {
	firms: Array<FirmRecord & { contactable: true }>
	/** Matches for the whole search. Protected and unknown firms are not counted. */
	total: number
	page: number
	page_size: number
}

export type FirmReadResult = FirmDetail & {
	/**
	 * True only when the register says the firm is NOT advertising protected. A firm that is
	 * protected, or where the register is silent or conflicting, is not contactable.
	 */
	contactable: boolean
}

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
	callId?: string
}

export function createFirmLookupService(deps: { adapter: RegisterAdapter; debit: LookupDebit }) {
	async function charged<T>(call: LookupCall, ctx: LookupContext, run: () => Promise<T>) {
		const result = await deps.debit.charge({
			workspaceId: ctx.workspaceId,
			actorId: ctx.actorId,
			call,
			callId: ctx.callId ?? randomUUID(),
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
		getFirm(cvrNumber: string, ctx: LookupContext): Promise<FirmReadResult | null> {
			return charged('get_firm', ctx, async () => {
				const firm = await deps.adapter.getFirm(cvrNumber)
				if (!firm) return null
				return { ...firm, contactable: isContactable(firm) }
			})
		},
	}
}

export type FirmLookupService = ReturnType<typeof createFirmLookupService>
