import { PROVIDER_FULL_ACCESS_NOTE } from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import {
	DINERO_BRIDGE_BOOKING_TOOL_NAMES,
	DINERO_BRIDGE_DRAFT_TOOL_NAMES,
	DINERO_BRIDGE_TOOL_NAMES,
} from '../../../../lib/integrations/providers/dinero/bridge'
import {
	DINERO_DRAFT_TOOLS,
	DINERO_READ_TOOLS,
	isDineroReadTool,
} from '../../../../lib/integrations/providers/dinero/tool-levels'
import { DINERO_APP_TOOL_NAMES } from '../../../../lib/integrations/providers/dinero/vat-check-tool'
import { classifyLevel, classifyTool } from '../../../../lib/integrations/tool-kinds'

describe('Dinero tool levels', () => {
	it('lists the 14 reads an agent could already call, by exact name, CamelCase ones included', () => {
		const already = [
			'list_organizations',
			'list_accounting_years',
			'get_chart_of_accounts',
			'list_purchase_accounts',
			'list_vat_types',
			'list_contacts',
			'get_contact',
			'GetContactByName',
			'list_vouchers',
			'get_purchase_voucher',
			'list_files',
			'list_voucher_file_cards',
			'get_purchase_drafts_for_file',
			'SearchBankTransactions',
		]
		for (const tool of already) expect(DINERO_READ_TOOLS).toContain(tool)
		expect(DINERO_READ_TOOLS).toContain('get_report')
		expect(new Set(DINERO_READ_TOOLS).size).toBe(DINERO_READ_TOOLS.length)
	})

	it('lets an agent read a finance voucher back, and the other look-only tools on the live list', () => {
		for (const tool of [
			'get_finance_voucher',
			'get_sales_credit_note',
			'list_invoices',
			'list_tradeoffers',
		]) {
			expect(DINERO_READ_TOOLS, tool).toContain(tool)
			expect(isDineroReadTool(tool), tool).toBe(true)
			expect(DINERO_DRAFT_TOOLS, tool).not.toContain(tool)
			// A read is never held behind the write check, so a Read agent calls it with no card.
			expect(classifyTool('dinero', tool), tool).toBe('read')
			expect(classifyLevel('dinero', tool), tool).toBe('read')
		}
		// The tools that book stay writes at Full, so booking still asks.
		for (const tool of ['BookVoucher', 'book_finance_voucher']) {
			expect(isDineroReadTool(tool), tool).toBe(false)
			expect(classifyTool('dinero', tool), tool).toBe('write')
			expect(classifyLevel('dinero', tool), tool).toBe('full')
		}
	})

	it('puts the draft tools at Draft: a voucher, a receipt, a group voucher, two draft deletes, a receipt on a purchase draft', () => {
		expect([...DINERO_DRAFT_TOOLS]).toEqual([
			'CreatePurchaseVoucher',
			'upload_file',
			'CreateFinanceVoucher',
			'delete_finance_voucher_draft',
			'delete_purchase_draft',
			'attach_file_to_purchase_draft',
		])
		for (const tool of DINERO_DRAFT_TOOLS) expect(DINERO_READ_TOOLS).not.toContain(tool)
	})

	it("puts our draft-only attach at Draft and Dinero's own attach at Full", () => {
		expect(classifyLevel('dinero', 'attach_file_to_purchase_draft')).toBe('draft')
		expect(classifyLevel('dinero', 'attach_file_to_voucher_card')).toBe('full')
	})

	it('leaves everything that books, pays, sends, deletes or writes to Full', () => {
		const full = [
			'BookVoucher',
			'book_finance_voucher',
			'create_trade_offer',
			'send_trade_offer',
			'generate_invoice_from_trade_offer',
			'add_purchase_payment',
			'add_invoice_payment',
			'create_invoice',
			'create_sales_credit_note',
			'create_contact',
			'update_contact',
			'create_product',
			'attach_file_to_voucher_card',
			'update_purchase_voucher_draft',
			'delete_invoice_draft',
			'delete_sales_credit_note_draft',
			'delete_purchase_voucher_draft',
			'delete_purchase_credit_note_draft',
			'submit_feedback',
			// A tool nobody has placed.
			'a_tool_dinero_adds_later',
		]
		for (const tool of full) {
			expect(DINERO_READ_TOOLS, tool).not.toContain(tool)
			expect(DINERO_DRAFT_TOOLS, tool).not.toContain(tool)
			expect(isDineroReadTool(tool), tool).toBe(false)
		}
	})

	it('places the four send tools at Full, and the gateway-answered reads at Read', () => {
		expect(DINERO_BRIDGE_BOOKING_TOOL_NAMES).toEqual([
			'send_invoice_email',
			'add_invoice_reminder',
			'book_invoice_reminder',
			'send_invoice_reminder_email',
		])
		for (const tool of DINERO_BRIDGE_BOOKING_TOOL_NAMES) {
			expect(isDineroReadTool(tool), tool).toBe(false)
			expect(DINERO_DRAFT_TOOLS).not.toContain(tool)
		}
		// Only list_posted_entries of the other bridge tools reads.
		const reads = DINERO_BRIDGE_TOOL_NAMES.filter(isDineroReadTool)
		expect(reads).toEqual(['list_posted_entries'])
		expect(DINERO_BRIDGE_DRAFT_TOOL_NAMES).toContain('list_posted_entries')
		for (const tool of DINERO_APP_TOOL_NAMES) expect(isDineroReadTool(tool), tool).toBe(true)
	})

	it('says what Full does in one line, for the picker to show next to Full', () => {
		expect(PROVIDER_FULL_ACCESS_NOTE.dinero).toBe(
			'Full lets the agent book vouchers. A booked voucher is only reversed by a counter-posting.',
		)
		expect(PROVIDER_FULL_ACCESS_NOTE.gmail).toBeUndefined()
	})
})
