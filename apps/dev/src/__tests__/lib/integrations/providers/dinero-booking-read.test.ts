import { describe, expect, it, vi } from 'vitest'
import { prepareBookingCard } from '../../../../lib/integrations/providers/dinero/booking-read'
import type { DineroOwnerCall } from '../../../../lib/integrations/providers/dinero/review'
import {
	BANK_ANTHROPIC_DEC,
	BANK_NONE,
	CHART,
	ENTRIES_VOUCHER_179,
	VOUCHER_179_DRAFT,
	VOUCHER_ANTHROPIC_DEC_CASH,
} from './dinero-booking-fixtures'

const ORG = 292196
const GUID = 'a4cf2618-6408-1494-14de-018287d79bbf'

/** A Dinero that answers each tool with the text it is given. */
function dinero(answers: Record<string, string | Error>): {
	call: DineroOwnerCall
	asked: Array<{ tool: string; args: Record<string, unknown> }>
} {
	const asked: Array<{ tool: string; args: Record<string, unknown> }> = []
	const call: DineroOwnerCall = async (tool, args) => {
		asked.push({ tool, args })
		const answer = answers[tool]
		if (answer instanceof Error) throw answer
		return answer === undefined ? { ok: false, text: 'not found' } : { ok: true, text: answer }
	}
	return { call, asked }
}

describe('prepareBookingCard', () => {
	it('refuses voucher 179 as it was before booking, and raises no card', async () => {
		const { call } = dinero({
			get_purchase_voucher: VOUCHER_179_DRAFT,
			get_chart_of_accounts: CHART,
			SearchBankTransactions: BANK_NONE,
			list_vouchers: '[]',
		})
		const out = await prepareBookingCard(
			call,
			{ organizationId: ORG, voucherGuid: GUID, timestamp: '0000000032E3358B' },
			'2026-12-22',
		)
		expect(out.kind).toBe('refuse')
		if (out.kind === 'refuse') {
			expect(out.text).toContain('Paid how')
			expect(out.text).toContain('63100 Udlæg ansatte og ejer')
		}
	})

	it('gives a correct draft a card with the voucher and its checks', async () => {
		const { call, asked } = dinero({
			get_purchase_voucher: VOUCHER_ANTHROPIC_DEC_CASH,
			get_chart_of_accounts: CHART,
			SearchBankTransactions: BANK_ANTHROPIC_DEC,
			list_vouchers: ENTRIES_VOUCHER_179,
		})
		const out = await prepareBookingCard(
			call,
			{
				organizationId: ORG,
				voucherGuid: 'fe11d88a-5f36-a9c3-e290-fe794f9eaa6a',
				timestamp: '0000000032FC7E17',
			},
			'2026-12-25',
		)
		expect(out.kind).toBe('card')
		if (out.kind === 'card') {
			expect(out.lines.filter((l) => l.startsWith('Checked: '))).toHaveLength(4)
			expect(out.lines).toContain('Date: 2026-12-21')
		}
		// Only reads, and the bank search names the supplier and a window around the voucher date.
		expect(asked.map((a) => a.tool).sort()).toEqual([
			'SearchBankTransactions',
			'get_chart_of_accounts',
			'get_purchase_voucher',
			'list_vouchers',
		])
		const bank = asked.find((a) => a.tool === 'SearchBankTransactions')?.args
		expect(bank).toMatchObject({
			organizationId: ORG,
			fromDate: '2026-12-18',
			toDate: '2026-12-25',
			searchTerm: 'anthropic',
			includeReconciled: true,
		})
	})

	it('checks the arguments before any read, so a bad guid or organization reaches no one', async () => {
		for (const args of [
			{},
			{ organizationId: ORG, voucherGuid: "x'; DROP TABLE" },
			{ organizationId: 'abc', voucherGuid: GUID },
			{ organizationId: -1, voucherGuid: GUID },
			'not an object',
			null,
		]) {
			const { call, asked } = dinero({ get_purchase_voucher: VOUCHER_179_DRAFT })
			const out = await prepareBookingCard(call, args)
			expect(out.kind, JSON.stringify(args)).toBe('refuse')
			expect(asked).toEqual([])
		}
	})

	it('still raises the card, and says the checks could not run, when Dinero does not show the voucher', async () => {
		const { call } = dinero({})
		const out = await prepareBookingCard(call, { organizationId: ORG, voucherGuid: GUID })
		expect(out.kind).toBe('card')
		if (out.kind === 'card') {
			expect(out.lines).toHaveLength(1)
			expect(out.lines[0]).toContain('Checks could not run')
			expect(out.lines.some((l) => l.startsWith('Checked'))).toBe(false)
		}
	})

	it('still raises the card when Dinero cannot be reached', async () => {
		const call: DineroOwnerCall = vi.fn().mockRejectedValue(new Error('network down'))
		const out = await prepareBookingCard(call, { organizationId: ORG, voucherGuid: GUID })
		expect(out.kind).toBe('card')
		if (out.kind === 'card') expect(out.lines[0]).toContain('Dinero could not be reached')
	})

	it('does not pass a check whose read failed: the bank read missing leaves paid-how unchecked', async () => {
		const { call } = dinero({
			get_purchase_voucher: VOUCHER_ANTHROPIC_DEC_CASH,
			get_chart_of_accounts: CHART,
			list_vouchers: '[]',
		})
		const out = await prepareBookingCard(
			call,
			{ organizationId: ORG, voucherGuid: GUID },
			'2026-12-25',
		)
		expect(out.kind).toBe('card')
		if (out.kind === 'card') {
			expect(out.lines.some((l) => l.startsWith('Checked: Paid how'))).toBe(false)
			expect(out.lines.some((l) => l.includes('Paid how could not be checked'))).toBe(true)
		}
	})
})
