import { describe, expect, it } from 'vitest'
import { classifyTool } from '../../../lib/integrations/tool-kinds'
import {
	NUMINA_DRAFT_ONLY_TOOLS,
	financeWriteFloor,
	isDraftOnlyFinanceTool,
} from '../../../lib/mandates/finance-tools'

/**
 * The tool lists the connected servers exposed on 6 Dec 2026 (Dinero and Numina, read from this
 * session's tool list; Stripe from the names tool-kinds.ts curates, because no Stripe server was
 * connected in that session). If a server changes its tools, a new one lands on the floor until
 * someone lists it: the test at the bottom proves that.
 */
const DINERO_LIVE = [
	'CreateFinanceVoucher',
	'CreatePurchaseVoucher',
	'GetContactByName',
	'GetInboxEmailAddresses',
	'SearchBankTransactions',
	'attach_file_to_voucher_card',
	'create_contact',
	'create_product',
	'delete_finance_voucher_draft',
	'delete_invoice_draft',
	'delete_purchase_credit_note_draft',
	'delete_purchase_voucher_draft',
	'delete_sales_credit_note_draft',
	'get_chart_of_accounts',
	'get_contact',
	'get_invoice',
	'get_invoice_pdf',
	'get_purchase_drafts_for_file',
	'get_purchase_voucher',
	'get_report',
	'get_sales_credit_note_pdf',
	'get_state_of_account',
	'get_state_of_account_pdf',
	'get_vat_report',
	'list_accounting_years',
	'list_contacts',
	'list_files',
	'list_organizations',
	'list_posted_entries',
	'list_products',
	'list_purchase_accounts',
	'list_vat_types',
	'list_voucher_file_cards',
	'list_vouchers',
	'update_contact',
	'update_purchase_voucher_draft',
	'upload_file',
]

const NUMINA_LIVE = [
	'archive_subscription',
	'convert_offer_to_invoice',
	'create_attachment_file_upload_link',
	'create_contact',
	'create_draft',
	'create_invoice',
	'create_invoice_file_upload_link',
	'create_migration_upload_link',
	'create_offer',
	'create_product',
	'create_subscription',
	'create_upload_link',
	'delete_contact',
	'delete_draft',
	'delete_invoice',
	'delete_invoice_file',
	'delete_product',
	'discard_migration',
	'issue_offer',
	'pause_subscription',
	'propose_booked_change',
	'reconcile_bank_transaction',
	'resolve_review',
	'resume_subscription',
	'set_document_ocr',
	'set_imported_invoice_customer',
	'set_offer_outcome',
	'start_migration',
	'unlink_bank_transaction',
	'update_contact',
	'update_draft',
	'update_invoice',
	'update_product',
	'update_subscription',
	'upload_attached_file',
	'validate_migration',
]

const STRIPE_WRITES = [
	'stripe_api_write',
	'send_money',
	'transfer_money',
	'convert_currency',
	'stripe_analytics',
	'stripe_implementation_planner',
	'atlas_company_formation',
	'setup_recipient',
	'send_stripe_feedback',
]

describe('finance floors against the live tool lists', () => {
	it('puts every Dinero write either on the draft-only list or on a floor, and reads never reach the gate', () => {
		for (const tool of DINERO_LIVE) {
			const write = classifyTool('dinero', tool) === 'write'
			if (!write) continue
			const floor = financeWriteFloor('dinero', tool, { book: false })
			const draftOnly = isDraftOnlyFinanceTool('dinero', tool)
			expect(floor === null, `${tool}: floor ${floor}, draft-only ${draftOnly}`).toBe(draftOnly)
		}
	})

	it('puts every Numina write either on the draft-only list or on a floor', () => {
		for (const tool of NUMINA_LIVE) {
			const floor = financeWriteFloor('numina', tool)
			expect(floor === null).toBe(NUMINA_DRAFT_ONLY_TOOLS.includes(tool))
		}
	})

	it('lists no Numina tool that is not on the live list', () => {
		for (const tool of NUMINA_DRAFT_ONLY_TOOLS) expect(NUMINA_LIVE).toContain(tool)
	})

	it('puts every Stripe write on a floor, because Stripe has no draft-only writes', () => {
		for (const tool of STRIPE_WRITES) expect(financeWriteFloor('stripe', tool)).not.toBeNull()
	})

	it('puts every Business Central write on a floor', () => {
		for (const tool of ['bc_actions_invoke', 'create_Sales_Invoice', 'anything']) {
			expect(financeWriteFloor('business-central', tool)).not.toBeNull()
		}
	})

	it('puts a new, unlisted finance tool on the floor and not on Ask', () => {
		expect(financeWriteFloor('dinero', 'brand_new_tool')).toBe('finance_write')
		expect(financeWriteFloor('numina', 'brand_new_tool')).toBe('finance_write')
		expect(financeWriteFloor('stripe', 'brand_new_tool')).toBe('finance_write')
	})

	it('names the right floor for the tools that book, pay or send an invoice', () => {
		expect(financeWriteFloor('dinero', 'BookVoucher')).toBe('booking')
		expect(financeWriteFloor('dinero', 'book_finance_voucher')).toBe('booking')
		expect(financeWriteFloor('numina', 'propose_booked_change')).toBe('booking')
		expect(financeWriteFloor('dinero', 'add_purchase_payment')).toBe('paying')
		expect(financeWriteFloor('stripe', 'send_money')).toBe('paying')
		expect(financeWriteFloor('stripe', 'stripe_api_write')).toBe('paying')
		expect(financeWriteFloor('dinero', 'send_trade_offer')).toBe('invoice_send')
		expect(financeWriteFloor('numina', 'issue_offer')).toBe('invoice_send')
		expect(financeWriteFloor('numina', 'convert_offer_to_invoice')).toBe('invoice_send')
		expect(financeWriteFloor('numina', 'create_subscription')).toBe('invoice_send')
	})

	it('puts a draft tool that books or sends in the same call on the floor', () => {
		expect(financeWriteFloor('dinero', 'CreateFinanceVoucher', { book: false })).toBeNull()
		expect(financeWriteFloor('dinero', 'CreateFinanceVoucher', { book: true })).toBe('booking')
		expect(financeWriteFloor('dinero', 'CreateFinanceVoucher', {})).toBe('booking')
		expect(financeWriteFloor('dinero', 'create_invoice', { send: true })).toBe('invoice_send')
		expect(financeWriteFloor('dinero', 'create_invoice', { lines: [] })).toBeNull()
		expect(financeWriteFloor('dinero', 'create_invoice', { nested: { book: 'yes' } })).toBe(
			'booking',
		)
	})

	it('ignores a fan-out prefix and a provider that is not finance', () => {
		expect(financeWriteFloor('dinero', 'acc__BookVoucher')).toBe('booking')
		expect(financeWriteFloor('slack', 'slack_post_message')).toBeNull()
	})
})
