/**
 * Which access level each Dinero tool needs. An exact-name list, never name rules: Dinero's names
 * are CamelCase (GetContactByName, SearchBankTransactions) so the usual read verbs cannot read
 * them, and a tool Dinero adds later must not open to anyone by accident. Anything not named here
 * needs Full.
 *
 * - Read: tools that only look. The 14 an agent was already allowed to call, plus the other reads
 *   on Dinero's live list (get_report, the PDFs, get_invoice, get_finance_voucher, the invoice and
 *   trade offer lists, the state of account, products, the inbox address) and the read tools the gateway answers itself (list_posted_entries in
 *   ./bridge.ts, get_vat_report in ./vat-check-tool.ts).
 * - Draft: tools that save something a person then looks at in Dinero. CreatePurchaseVoucher has
 *   no argument that books. upload_file puts a receipt in the archive, which does not touch the
 *   books. CreateFinanceVoucher is a draft only while its book argument is false: it books in the
 *   same call when it is not, so the gateway checks the arguments (dineroCallRefusal in
 *   ./action-log.ts) and a Draft agent that sends anything but book false is refused.
 * - Draft also holds the three guarded draft tools of ./bridge.ts, so the bookkeeper can tidy its
 *   own drafts and a person still books: the two deletes, and attach_file_to_purchase_draft, which
 *   puts a receipt on a purchase voucher draft. Each reads the voucher first and goes ahead only
 *   when its status is Draft.
 * - Full: everything else. BookVoucher and book_finance_voucher, both payment tools, the trade
 *   offer tools, the four tools that email an invoice or chase a late one, invoices and credit
 *   notes, contact and product writes, every delete, and submit_feedback.
 *
 * This file imports nothing so the sorter in ../../tool-kinds.ts can read it without a cycle. A
 * test keeps it in step with the gateway's own tools (./bridge.ts, ./vat-check-tool.ts).
 */
export const DINERO_READ_TOOLS: readonly string[] = [
	// The 14 an agent could already call.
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
	// The other reads.
	'get_report',
	'GetInboxEmailAddresses',
	'get_invoice',
	'get_invoice_pdf',
	'get_sales_credit_note_pdf',
	'list_products',
	'get_state_of_account',
	'get_state_of_account_pdf',
	// Read-backs of a booking and the lists around it (live tool list, 23 Dec 2026).
	'get_finance_voucher',
	'get_sales_credit_note',
	'list_invoices',
	'list_tradeoffers',
	// Answered by our own gateway, never sent to Dinero.
	'list_posted_entries',
	'get_vat_report',
]

export const DINERO_DRAFT_TOOLS: readonly string[] = [
	'CreatePurchaseVoucher',
	'upload_file',
	'CreateFinanceVoucher',
	// Remove a draft, or put a receipt on one. These are our own gateway tools: they read the voucher
	// first and act only when it is still a draft (./bridge.ts), so none can reach a booked voucher.
	// Dinero's own delete tools are not placed here: their handling of a booked voucher is not read,
	// so they stay at Full. attach_file_to_voucher_card stays at Full too: Dinero describes it as the
	// way to fill in missing receipts on booked vouchers, so it is not limited to drafts. A receipt
	// on a purchase draft goes through attach_file_to_purchase_draft instead; a receipt on a
	// finance (manual) voucher still needs Full.
	'delete_finance_voucher_draft',
	'delete_purchase_draft',
	'attach_file_to_purchase_draft',
]

const READ: ReadonlySet<string> = new Set(DINERO_READ_TOOLS)

/**
 * True for a tool that only looks. Every other Dinero tool changes something (or is one nobody has
 * placed yet), so every call to one goes in the action log and is stopped once the books are approved.
 */
export function isDineroReadTool(tool: string): boolean {
	return READ.has(tool)
}
