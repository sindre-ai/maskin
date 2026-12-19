import type { FloorId } from '@maskin/shared'
import {
	DINERO_BRIDGE_BOOKING_TOOL_NAMES,
	DINERO_BRIDGE_DRAFT_TOOL_NAMES,
} from '../integrations/providers/dinero/bridge'

/**
 * Finance providers: every write is a hard floor unless the tool is on that provider's named
 * draft-only list. A tool name alone is not enough to see a payment inside it (Stripe's
 * stripe_api_write takes any POST, PATCH, PUT or DELETE), so the default is the floor and a tool
 * leaves it only by being named here after someone read what it does. A new tool a server adds
 * later sits on the floor until it is listed (CTO, 3 Dec 22:43).
 */
export const FINANCE_PROVIDERS: ReadonlySet<string> = new Set([
	'stripe',
	'dinero',
	'numina',
	'business-central',
])

/**
 * Numina, read from the live tool list on 6 Dec 2026. Numina's MCP cannot book: a draft waits in
 * Numina for the owner. Listed are the tools that make, edit, remove or attach to a draft, or touch
 * contacts and products, so a person still books or sends. Left on the floor on purpose:
 * - issue_offer (sends an offer to a customer) and convert_offer_to_invoice (makes an invoice);
 * - create_subscription, update_subscription, pause_subscription, resume_subscription and
 *   archive_subscription (a recurring invoice can book and send on its own);
 * - propose_booked_change (a correction to a booked entry) and resolve_review;
 * - set_offer_outcome, the migration tools (start, validate, discard, create_migration_upload_link).
 * Reads are not here: they never reach the gate.
 */
export const NUMINA_DRAFT_ONLY_TOOLS: readonly string[] = [
	'create_draft',
	'update_draft',
	'delete_draft',
	'create_invoice',
	'update_invoice',
	'delete_invoice',
	'delete_invoice_file',
	'create_offer',
	'create_contact',
	'update_contact',
	'delete_contact',
	'create_product',
	'update_product',
	'delete_product',
	'reconcile_bank_transaction',
	'unlink_bank_transaction',
	'set_document_ocr',
	'set_imported_invoice_customer',
	'create_upload_link',
	'create_attachment_file_upload_link',
	'create_invoice_file_upload_link',
	'upload_attached_file',
]

/**
 * The Dinero tools that are not a floor: they read, or make, edit or remove a draft, and none
 * books, pays or sends. This is the list that lived in dinero/allowed-tools.ts until the access
 * levels bet removed that file (levels now live in dinero/tool-levels.ts, which has no list of
 * what is a draft in this sense: create_invoice and the contact writes are Full there but are
 * still drafts here). Kept as it was, so the floors read the same as before the merge. The two
 * argument-checked tools in it (CreateFinanceVoucher, create_invoice, create_sales_credit_note)
 * still need the check below.
 */
const DINERO_DRAFT_ONLY_TOOLS: readonly string[] = [
	'CreatePurchaseVoucher',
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
	'upload_file',
	'CreateFinanceVoucher',
	'get_report',
	'attach_file_to_voucher_card',
	'GetInboxEmailAddresses',
	'create_invoice',
	'create_sales_credit_note',
	'get_invoice',
	'get_invoice_pdf',
	'get_sales_credit_note_pdf',
	'create_contact',
	'update_contact',
	'create_product',
	'list_products',
	'get_state_of_account',
	'get_state_of_account_pdf',
	'delete_invoice_draft',
	'delete_sales_credit_note_draft',
	'delete_purchase_voucher_draft',
	'delete_purchase_credit_note_draft',
	...DINERO_BRIDGE_DRAFT_TOOL_NAMES,
	// Answered from our own review log, never sent to Dinero: it only reads. Named here, not imported
	// from vat-check-tool.ts, because that file reaches the gateway and so loops back to this one.
	'get_vat_report',
]

/** Stripe and Business Central have no draft-only writes: every write is a floor. */
const DRAFT_ONLY: Record<string, ReadonlySet<string>> = {
	dinero: new Set(DINERO_DRAFT_ONLY_TOOLS),
	numina: new Set(NUMINA_DRAFT_ONLY_TOOLS),
	stripe: new Set(),
	'business-central': new Set(),
}

const BOOKING_TOOLS: ReadonlySet<string> = new Set([
	'BookVoucher',
	'book_finance_voucher',
	'propose_booked_change',
	...DINERO_BRIDGE_BOOKING_TOOL_NAMES,
])
const PAYING_TOOLS: ReadonlySet<string> = new Set([
	'add_purchase_payment',
	'add_invoice_payment',
	'send_money',
	'transfer_money',
	'convert_currency',
	'stripe_api_write',
])
const INVOICE_SEND_TOOLS: ReadonlySet<string> = new Set([
	'send_trade_offer',
	'generate_invoice_from_trade_offer',
	'issue_offer',
	'convert_offer_to_invoice',
	'create_subscription',
	'update_subscription',
	'pause_subscription',
	'resume_subscription',
	'archive_subscription',
])

/** A draft tool whose arguments could also book or send, so the name alone does not clear it. */
const DRAFT_ARGUMENT_CHECKED: ReadonlySet<string> = new Set([
	'CreateFinanceVoucher',
	'create_invoice',
	'create_sales_credit_note',
])

function valuesUnderKey(pattern: RegExp, value: unknown, out: unknown[] = []): unknown[] {
	if (Array.isArray(value)) {
		for (const item of value) valuesUnderKey(pattern, item, out)
	} else if (value && typeof value === 'object') {
		for (const [key, inner] of Object.entries(value)) {
			if (pattern.test(key)) out.push(inner)
			valuesUnderKey(pattern, inner, out)
		}
	}
	return out
}

/** Strips a fan-out prefix: `acc__create_invoice` becomes `create_invoice`. */
function bareName(tool: string): string {
	const i = tool.lastIndexOf('__')
	return i === -1 ? tool : tool.slice(i + 2)
}

export function isFinanceProvider(provider: string | null | undefined): boolean {
	return !!provider && FINANCE_PROVIDERS.has(provider)
}

/** True when the tool is on its provider's named draft-only list. */
export function isDraftOnlyFinanceTool(provider: string, tool: string): boolean {
	return DRAFT_ONLY[provider]?.has(bareName(tool)) ?? false
}

/**
 * The floor a finance WRITE falls on, or null when the call stays a draft. Call it only for
 * writes: a read never reaches the gate. Not a finance provider, null.
 *
 * Names that book, pay or send an invoice get that floor. A tool on the draft-only list is clear,
 * except an argument-checked one (CreateFinanceVoucher, create_invoice, create_sales_credit_note)
 * that carries a book or send value other than false: that is a booking or a send, so the floor.
 * Anything else, a new tool included, is finance_write.
 */
export function financeWriteFloor(provider: string, tool: string, args?: unknown): FloorId | null {
	if (!isFinanceProvider(provider)) return null
	const name = bareName(tool)
	if (BOOKING_TOOLS.has(name)) return 'booking'
	if (PAYING_TOOLS.has(name)) return 'paying'
	if (INVOICE_SEND_TOOLS.has(name)) return 'invoice_send'
	if (!isDraftOnlyFinanceTool(provider, name)) return 'finance_write'
	if (DRAFT_ARGUMENT_CHECKED.has(name)) {
		const booking = valuesUnderKey(/book/i, args)
		if (booking.some((v) => v !== false)) return 'booking'
		const sending = valuesUnderKey(/send/i, args)
		if (sending.some((v) => v !== false)) return 'invoice_send'
		if (name === 'CreateFinanceVoucher') {
			// A missing book argument books nothing on its own, but the existing gateway check
			// requires an explicit false, so a call without one stays on the floor here too.
			const top = (args as { book?: unknown } | null | undefined)?.book
			if (top !== false) return 'booking'
		}
	}
	return null
}
