/**
 * Tool levels for Resend and Numina, listed by exact name. Read tools look, draft tools prepare
 * something a person checks or that sends nothing to a customer, and everything not listed here
 * is full. A name missing from these sets is therefore refused to a Read or Draft agent, never
 * opened by accident. No prefix rule: Resend's names are dashed (get-contact) and Numina's are
 * not all read verbs, so each name was checked against the vendor's own tool text (2 Dec 2026).
 *
 * Kept in its own file so tool-kinds.ts only needs one line per provider and level.
 */

/**
 * Resend, read. Left out on purpose although they read: get-webhook and list-webhooks (the
 * signing secret), list-api-keys and list-oauth-grants (credentials), because the bet keeps API
 * keys and webhooks at full.
 */
export const RESEND_READ_TOOLS: ReadonlySet<string> = new Set([
	'get-automation',
	'get-automation-runs',
	'get-broadcast',
	'get-contact',
	'get-contact-import',
	'get-contact-property',
	'get-domain',
	'get-domain-claim',
	'get-email',
	'get-email-metrics',
	'get-file-upload',
	'get-inbox',
	'get-inbox-agent',
	'get-inbox-draft',
	'get-inbox-thread',
	'get-inbox-thread-email',
	'get-log',
	'get-received-email',
	'get-received-email-attachment',
	'get-segment',
	'get-sent-email-attachment',
	'get-suppression',
	'get-template',
	'get-topic',
	'get-usage',
	'get-webhook-event',
	'list-broadcast-clicked-links',
	'list-broadcast-recipients',
	'list-broadcasts',
	'list-contact-imports',
	'list-contact-properties',
	'list-contact-segments',
	'list-contact-topics',
	'list-contacts',
	'list-domains',
	'list-emails',
	'list-inbox-drafts',
	'list-inbox-labels',
	'list-inbox-thread-emails',
	'list-inbox-threads',
	'list-inboxes',
	'list-logs',
	'list-received-email-attachments',
	'list-received-emails',
	'list-segments',
	'list-sent-email-attachments',
	'list-suppressions',
	'list-templates',
	'list-topics',
	'list-webhook-event-attempts',
	'list-webhook-events',
	'search-inbox-threads',
])

/**
 * Resend, draft: saves a draft, a template, a broadcast that is not sent, or a record (contact,
 * segment, suppression, file upload). None of them sends mail to anyone. The send tools
 * (send-email, send-batch-emails, send-broadcast, send-inbox-draft, send-new-inbox-email,
 * reply-to-inbox-thread-email, forward-inbox-thread-email, send-event) stay full.
 * get-tiptap-json-content is here and not in read because it also connects the agent to the
 * dashboard editor; compose-broadcast and compose-template need it first.
 */
export const RESEND_DRAFT_TOOLS: ReadonlySet<string> = new Set([
	'add-suppression',
	'compose-broadcast',
	'compose-template',
	'create-broadcast',
	'create-contact',
	'create-contact-property',
	'create-file-upload',
	'create-inbox-draft',
	'create-segment',
	'create-template',
	'get-tiptap-json-content',
	'publish-template',
	'update-broadcast',
	'update-contact',
	'update-inbox-draft',
	'update-template',
])

/**
 * Numina, read. validate_migration is left out: it starts a validation job on an upload.
 */
export const NUMINA_READ_TOOLS: ReadonlySet<string> = new Set([
	'get_account_balances',
	'get_bank_balances',
	'get_bank_transaction',
	'get_company_info',
	'get_contact',
	'get_document',
	'get_invoice',
	'get_invoice_delivery',
	'get_migration',
	'get_migration_guide',
	'get_migration_preview',
	'get_product',
	'get_subscription',
	'get_transaction',
	'get_trial_balance',
	'list_accounts',
	'list_bank_accounts',
	'list_booked_entries',
	'list_imported_invoices_without_customer',
	'list_invoice_files',
	'list_invoices',
	'list_missing_attachment_files',
	'list_products',
	'list_subscriptions',
	'list_vat_codes',
	'search_bank_transactions',
	'search_contacts',
	'search_documents',
	'search_ledger_entries',
])

/**
 * Numina, draft: the writes Numina itself describes as saving a draft, a link or a correction
 * that a person books or confirms in Numina. Nothing is booked, sent or deleted. Left at full on
 * purpose: delete_draft and delete_invoice (deletes), create_offer, issue_offer and
 * set_offer_outcome (an issued offer gets a number and counts as sent), the subscription tools
 * (a schedule that keeps making invoices), resolve_review (clears a person's flag), the contact
 * and product writes, the upload links and set_document_ocr, and the migration tools.
 */
export const NUMINA_DRAFT_TOOLS: ReadonlySet<string> = new Set([
	'convert_offer_to_invoice',
	'create_draft',
	'create_invoice',
	'propose_booked_change',
	'reconcile_bank_transaction',
	'unlink_bank_transaction',
	'update_draft',
	'update_invoice',
])

/**
 * The draft sets by provider id, in the shape of the DRAFT_TOOLS map in tool-kinds.ts, so that
 * map can spread it: `...RESEND_NUMINA_DRAFT_TOOLS`.
 */
export const RESEND_NUMINA_DRAFT_TOOLS: Record<string, ReadonlySet<string>> = {
	resend: RESEND_DRAFT_TOOLS,
	numina: NUMINA_DRAFT_TOOLS,
}
