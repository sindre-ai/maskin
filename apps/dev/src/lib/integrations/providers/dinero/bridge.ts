/**
 * The Dinero tools Dinero's own MCP server does not have. Dinero's public API (https://api.dinero.dk,
 * scope dineropublicapi:write) has them, so the gateway answers these calls itself with the same
 * sign-in token it uses for the hosted server, and adds the tools to the list the agent sees.
 *
 * Two groups (checked against the OpenAPI spec, 24 Nov 2026):
 *
 * - Booking tools (emailing a sales invoice, chasing a late one) reach the customer or the
 *   customer's books, so they need Full access, like BookVoucher
 *   (./tool-levels.ts). Each carries the version stamp (timestamp) of the document the agent
 *   looked at, so Dinero refuses it if the document changed since (dineroCallRefusal in
 *   ./action-log.ts checks it is there).
 * - Draft-handling tools, named so because they only read or touch a draft: list_posted_entries
 *   only reads (a Read tool); update_purchase_voucher_draft edits a purchase voucher draft (Dinero
 *   refuses a booked one), and delete_finance_voucher_draft and delete_purchase_draft remove a
 *   finance or purchase voucher draft, and attach_file_to_purchase_draft puts a receipt on a
 *   purchase voucher draft. update_purchase_voucher_draft stays at Full in ./tool-levels.ts; the
 *   two deletes and the attach are placed at Draft because they only ever remove or fill in a draft.
 *   Dinero's delete of a booked voucher books an offset entry instead, so the bridge reads the voucher first and sends
 *   the delete only when its status is Draft, with the timestamp it just read. Anything else is
 *   refused and nothing is deleted. The attach reads the voucher the same way and sends the update
 *   only for a Draft, with the voucher's own fields copied back, the file added and the timestamp
 *   it just read; for any other status nothing is sent.
 */

export const DINERO_API_URL = 'https://api.dinero.dk'

const API_TIMEOUT_MS = 30_000
const RESULT_LIMIT = 4000
/** A list of posted entries is the answer itself, so it gets more room than a confirmation. */
const ENTRIES_LIMIT = 200_000

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface BridgeTool {
	name: string
	description: string
	inputSchema: Record<string, unknown>
}

const organizationId = {
	type: 'integer',
	description: 'The numeric Dinero organization id, from list_organizations.',
}
const invoiceGuid = {
	type: 'string',
	description: 'The guid of the booked sales invoice (from list_vouchers or get_invoice).',
}
const timestamp = {
	type: 'string',
	description:
		'The timestamp of the version you looked at, from get_invoice. Dinero refuses the call if it changed since.',
}
const mail = {
	receiver: {
		type: 'string',
		description: 'Email address to send to. Leave out to use the contact on the invoice.',
	},
	subject: { type: 'string', description: 'Subject line. Leave out for Dinero’s default.' },
	message: { type: 'string', description: 'Message text. Leave out for Dinero’s default.' },
	sender: { type: 'string', description: 'Sender address. Leave out for the company default.' },
	ccToSender: { type: 'boolean', description: 'Send a copy to the sender.' },
	addVoucherAsPdfAttachment: { type: 'boolean', description: 'Attach the document as a PDF.' },
}

export const DINERO_BRIDGE_BOOKING_TOOLS: readonly BridgeTool[] = [
	{
		name: 'send_invoice_email',
		description:
			'Emails a booked sales invoice to the customer from Dinero, with a link to a public copy. The invoice must be booked. This sends a real email to a customer and cannot be taken back.',
		inputSchema: {
			type: 'object',
			properties: { organizationId, invoiceGuid, timestamp, ...mail },
			required: ['organizationId', 'invoiceGuid', 'timestamp'],
		},
	},
	{
		name: 'add_invoice_reminder',
		description:
			'Adds a reminder (rykker) draft to an overdue sales invoice. Dinero only allows it when the invoice is overdue, and again after 10 days. It has no effect until book_invoice_reminder books it. Fee flags default to false.',
		inputSchema: {
			type: 'object',
			properties: {
				organizationId,
				invoiceGuid,
				timestamp,
				date: { type: 'string', description: 'Reminder date, YYYY-MM-DD.' },
				title: { type: 'string' },
				description: { type: 'string' },
				withFee: { type: 'boolean' },
				withInterestFee: { type: 'boolean' },
				withCompensationFee: { type: 'boolean' },
				withDebtCollectionWarning: { type: 'boolean' },
			},
			required: ['organizationId', 'invoiceGuid', 'timestamp', 'date'],
		},
	},
	{
		name: 'book_invoice_reminder',
		description:
			'Books a reminder draft made with add_invoice_reminder. Only a booked reminder can be sent. Booked reminders cannot be deleted through this server.',
		inputSchema: {
			type: 'object',
			properties: {
				organizationId,
				invoiceGuid,
				reminderId: { type: 'string', description: 'The id add_invoice_reminder returned.' },
				timestamp: {
					type: 'string',
					description: 'The reminder’s own timestamp, from add_invoice_reminder.',
				},
			},
			required: ['organizationId', 'invoiceGuid', 'reminderId', 'timestamp'],
		},
	},
	{
		name: 'send_invoice_reminder_email',
		description:
			'Emails the latest booked reminder on a sales invoice to the customer. This sends a real email to a customer and cannot be taken back.',
		inputSchema: {
			type: 'object',
			properties: { organizationId, invoiceGuid, timestamp, ...mail },
			required: ['organizationId', 'invoiceGuid', 'timestamp'],
		},
	},
]

const voucherGuid = {
	type: 'string',
	description: 'The guid of the voucher draft (from list_vouchers or get_purchase_voucher).',
}

export const DINERO_BRIDGE_DRAFT_TOOLS: readonly BridgeTool[] = [
	{
		name: 'list_posted_entries',
		description:
			'Lists the posted entries (bookings) of one organization for a date range, so a trial balance can be built for any period. Read only. The range cannot cross an accounting year. Large ranges are slow: ask for one month or one quarter at a time.',
		inputSchema: {
			type: 'object',
			properties: {
				organizationId,
				fromDate: { type: 'string', description: 'First day, YYYY-MM-DD.' },
				toDate: { type: 'string', description: 'Last day, YYYY-MM-DD.' },
				includePrimo: {
					type: 'boolean',
					description: 'Include the opening balance entries. Default true.',
				},
			},
			required: ['organizationId', 'fromDate', 'toDate'],
		},
	},
	{
		name: 'update_purchase_voucher_draft',
		description:
			'Replaces the contents of a purchase voucher draft. Dinero refuses a booked voucher. Send the whole voucher, as get_purchase_voucher shows it, with your changes: lines you leave out are removed. Does not book.',
		inputSchema: {
			type: 'object',
			properties: {
				organizationId,
				voucherGuid,
				timestamp: {
					type: 'string',
					description:
						'The timestamp of the version you looked at, from get_purchase_voucher. Dinero refuses the call if it changed since.',
				},
				voucherDate: { type: 'string', description: 'Date of the voucher, YYYY-MM-DD.' },
				purchaseType: { type: 'string', description: 'cash or credit.' },
				contactGuid: { type: 'string', description: 'The supplier contact guid.' },
				lines: {
					type: 'array',
					description:
						'The voucher lines. Each has amount (number, required) and optionally accountNumber, description and vatCode.',
					items: {
						type: 'object',
						properties: {
							amount: { type: 'number' },
							accountNumber: { type: 'integer' },
							description: { type: 'string' },
							vatCode: { type: 'string' },
						},
						required: ['amount'],
					},
				},
				paymentDate: { type: 'string', description: 'Payment deadline, YYYY-MM-DD. Credit only.' },
				fileGuid: { type: 'string', description: 'The receipt file guid from upload_file.' },
				depositAccountNumber: { type: 'integer', description: 'Cash purchases only.' },
				regionKey: { type: 'string', description: 'EU, DK or World. Cash purchases only.' },
				currencyKey: { type: 'string', description: 'Credit purchases only. Default DKK.' },
				externalReference: { type: 'string', description: 'Up to 128 characters.' },
			},
			required: [
				'organizationId',
				'voucherGuid',
				'timestamp',
				'voucherDate',
				'purchaseType',
				'contactGuid',
				'lines',
			],
		},
	},
	{
		name: 'attach_file_to_purchase_draft',
		description:
			'Puts a receipt on a purchase voucher that is still a draft. Refused, with nothing changed, when the voucher is booked or being edited: a receipt on a booked voucher needs Full access. The voucher is read first and written back as it is, with only the file added, so no line changes. Does not book.',
		inputSchema: {
			type: 'object',
			properties: {
				organizationId,
				voucherGuid,
				fileGuid: { type: 'string', description: 'The receipt file guid from upload_file.' },
			},
			required: ['organizationId', 'voucherGuid', 'fileGuid'],
		},
	},
	{
		name: 'delete_purchase_draft',
		description:
			'Deletes a purchase voucher that is still a draft, such as an empty scan draft. Refused, with nothing deleted, when the voucher is booked or being edited: a booked voucher is corrected with a counter-posting instead.',
		inputSchema: {
			type: 'object',
			properties: { organizationId, voucherGuid },
			required: ['organizationId', 'voucherGuid'],
		},
	},
	{
		name: 'delete_finance_voucher_draft',
		description:
			'Deletes a finance voucher (manual voucher) that is still a draft. Refused, with nothing deleted, when the voucher is booked or being edited: a booked voucher is corrected with a counter-posting instead.',
		inputSchema: {
			type: 'object',
			properties: { organizationId, voucherGuid },
			required: ['organizationId', 'voucherGuid'],
		},
	},
]

export const DINERO_BRIDGE_TOOLS: readonly BridgeTool[] = [
	...DINERO_BRIDGE_BOOKING_TOOLS,
	...DINERO_BRIDGE_DRAFT_TOOLS,
]

export const DINERO_BRIDGE_BOOKING_TOOL_NAMES: readonly string[] = DINERO_BRIDGE_BOOKING_TOOLS.map(
	(t) => t.name,
)
export const DINERO_BRIDGE_DRAFT_TOOL_NAMES: readonly string[] = DINERO_BRIDGE_DRAFT_TOOLS.map(
	(t) => t.name,
)

export const DINERO_BRIDGE_TOOL_NAMES: readonly string[] = DINERO_BRIDGE_TOOLS.map((t) => t.name)

export function isDineroBridgeTool(name: string): boolean {
	return DINERO_BRIDGE_TOOL_NAMES.includes(name)
}

export interface BridgeResult {
	isError: boolean
	text: string
	/**
	 * The voucher exactly as the bridge read it before a guarded delete or attach, whatever the
	 * outcome. The gateway writes it into the action log, so a wrong change can be undone from the log.
	 */
	voucherBefore?: unknown
}

type Args = Record<string, unknown>

function text(args: Args, key: string): string | undefined {
	const v = args[key]
	return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
}

/** Dinero's organization id is the number list_organizations returns, never a guid. */
function organizationIdOf(args: Args): string | undefined {
	const v = args.organizationId
	if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return String(v)
	return typeof v === 'string' && /^[1-9][0-9]{0,15}$/.test(v.trim()) ? v.trim() : undefined
}

function flag(args: Args, key: string): boolean | undefined {
	return typeof args[key] === 'boolean' ? (args[key] as boolean) : undefined
}

function mailBody(args: Args): Record<string, unknown> {
	return {
		Timestamp: text(args, 'timestamp'),
		Sender: text(args, 'sender'),
		CcToSender: flag(args, 'ccToSender'),
		Receiver: text(args, 'receiver'),
		Subject: text(args, 'subject'),
		Message: text(args, 'message'),
		AddVoucherAsPdfAttachment: flag(args, 'addVoucherAsPdfAttachment'),
	}
}

interface ApiCall {
	method: 'GET' | 'POST' | 'PUT' | 'DELETE'
	path: string
	query?: Record<string, string>
	body?: Record<string, unknown>
	/** How much of the answer is kept. Default RESULT_LIMIT. */
	limit?: number
	/** A read made first. Its answer decides whether the call goes ahead, and may fill in its body. */
	preflight?: {
		path: string
		decide: (answer: unknown) => { body: Record<string, unknown> } | { refusal: string }
	}
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

function uuidArg(args: Args, key: string): string | null {
	const v = text(args, key)
	return v && GUID.test(v) ? v : null
}

function voucherLines(args: Args): Record<string, unknown>[] | string {
	const lines = args.lines
	if (!Array.isArray(lines) || lines.length === 0) return 'lines must list at least one line.'
	const out: Record<string, unknown>[] = []
	for (const line of lines) {
		const l = line && typeof line === 'object' ? (line as Args) : {}
		if (typeof l.amount !== 'number' || !Number.isFinite(l.amount))
			return 'Every line needs an amount that is a number.'
		out.push({
			Amount: l.amount,
			AccountNumber: typeof l.accountNumber === 'number' ? l.accountNumber : undefined,
			Description: text(l, 'description'),
			VatCode: text(l, 'vatCode'),
		})
	}
	return out
}

const FILE_GUID = /^[A-Za-z0-9_-]{8,64}$/

/** A value from a Dinero answer that is present, or undefined, so a null is left out of a body. */
function present<T>(v: T | null | undefined): T | undefined {
	return v === null || v === undefined ? undefined : v
}

/**
 * The update body that puts a file on a purchase voucher the bridge has just read: the voucher's
 * own fields copied back (lines as the amount paid, VAT included), the file added, and the
 * timestamp from that read. Refuses unless the status is exactly Draft.
 */
function attachBody(
	answer: unknown,
	fileGuid: string,
): { body: Record<string, unknown> } | { refusal: string } {
	const a = answer && typeof answer === 'object' ? (answer as Args) : {}
	const stamp = typeof a.Timestamp === 'string' ? a.Timestamp.trim() : ''
	if (a.Status !== 'Draft' || stamp.length === 0) {
		return {
			refusal: `The voucher is not a draft (status: ${typeof a.Status === 'string' ? a.Status : 'unknown'}). A receipt on a booked voucher needs Full access, so nothing was changed.`,
		}
	}
	const read = Array.isArray(a.Lines) ? (a.Lines as unknown[]) : []
	if (read.length === 0) {
		return { refusal: 'The draft has no lines to copy back, so nothing was changed.' }
	}
	const lines: Record<string, unknown>[] = []
	for (const item of read) {
		const l = item && typeof item === 'object' ? (item as Args) : {}
		if (typeof l.AmountInclVatValue !== 'number' || !Number.isFinite(l.AmountInclVatValue)) {
			return { refusal: 'A line on the draft has no amount to copy back, so nothing was changed.' }
		}
		lines.push({
			Amount: l.AmountInclVatValue,
			AccountNumber: present(l.AccountNumber),
			Description: present(l.Description),
			VatCode: present(l.VatCode),
			AccountTagName: present(l.AccountTagName),
			SynonymWithMostWeight: present(l.AccountTagSynonym),
			TagId: present(l.AccountWeightTagId),
			TagVersion: present(l.AccountWeightTagVersion),
		})
	}
	return {
		body: {
			Timestamp: stamp,
			VoucherDate: present(a.VoucherDate),
			PurchaseType: present(a.PurchaseType),
			ContactGuid: present(a.ContactGuid),
			Lines: lines,
			PaymentDate: present(a.PaymentDate),
			FileGuid: fileGuid,
			DepositAccountNumber: present(a.DepositAccountNumber),
			RegionKey: present(a.RegionKey),
			CurrencyKey: present(a.CurrencyKey),
			ExternalReference: present(a.ExternalReference),
		},
	}
}

/** The Dinero API request for one bridge tool, or a plain-words reason it cannot be made. */
function buildCall(tool: string, args: Args): ApiCall | string {
	const org = organizationIdOf(args)
	if (!org) return 'organizationId must be the numeric organization id from list_organizations.'

	if (tool === 'list_posted_entries') {
		const from = text(args, 'fromDate')
		const to = text(args, 'toDate')
		if (!from || !to || !ISO_DATE.test(from) || !ISO_DATE.test(to))
			return 'fromDate and toDate must be YYYY-MM-DD.'
		const query: Record<string, string> = { fromDate: from, toDate: to }
		const primo = flag(args, 'includePrimo')
		if (primo !== undefined) query.includePrimo = String(primo)
		return { method: 'GET', path: `/v1/${org}/entries`, query, limit: ENTRIES_LIMIT }
	}

	if (tool === 'update_purchase_voucher_draft') {
		const voucher = uuidArg(args, 'voucherGuid')
		if (!voucher) return 'voucherGuid must be the guid of a purchase voucher draft.'
		const date = text(args, 'voucherDate')
		if (!date || !ISO_DATE.test(date)) return 'voucherDate must be YYYY-MM-DD.'
		const type = text(args, 'purchaseType')
		if (type !== 'cash' && type !== 'credit') return 'purchaseType must be cash or credit.'
		const contact = uuidArg(args, 'contactGuid')
		if (!contact) return 'contactGuid must be the guid of the supplier contact.'
		const lines = voucherLines(args)
		if (typeof lines === 'string') return lines
		const paymentDate = text(args, 'paymentDate')
		if (paymentDate && !ISO_DATE.test(paymentDate)) return 'paymentDate must be YYYY-MM-DD.'
		return {
			method: 'PUT',
			// The v1.1 route; Dinero answers a booked voucher with an error, it never edits one.
			path: `/v1.1/${org}/vouchers/purchase/${voucher}`,
			body: {
				Timestamp: text(args, 'timestamp'),
				VoucherDate: date,
				PurchaseType: type,
				ContactGuid: contact,
				Lines: lines,
				PaymentDate: paymentDate,
				FileGuid: text(args, 'fileGuid'),
				DepositAccountNumber:
					typeof args.depositAccountNumber === 'number' ? args.depositAccountNumber : undefined,
				RegionKey: text(args, 'regionKey'),
				CurrencyKey: text(args, 'currencyKey'),
				ExternalReference: text(args, 'externalReference'),
			},
		}
	}

	if (tool === 'attach_file_to_purchase_draft') {
		const voucher = uuidArg(args, 'voucherGuid')
		if (!voucher) return 'voucherGuid must be the guid of a purchase voucher draft.'
		const file = text(args, 'fileGuid')
		if (!file || !FILE_GUID.test(file))
			return 'fileGuid must be the receipt file guid from upload_file.'
		return {
			method: 'PUT',
			path: `/v1.1/${org}/vouchers/purchase/${voucher}`,
			preflight: {
				path: `/v1/${org}/vouchers/purchase/${voucher}`,
				decide: (answer) => attachBody(answer, file),
			},
		}
	}

	if (tool === 'delete_finance_voucher_draft' || tool === 'delete_purchase_draft') {
		const voucher = uuidArg(args, 'voucherGuid')
		if (!voucher)
			return `voucherGuid must be the guid of a ${tool === 'delete_purchase_draft' ? 'purchase' : 'finance'} voucher draft.`
		const path = `/v1/${org}/vouchers/${tool === 'delete_purchase_draft' ? 'purchase' : 'manuel'}/${voucher}`
		return {
			method: 'DELETE',
			path,
			preflight: {
				path,
				decide: (answer) => {
					const a = answer && typeof answer === 'object' ? (answer as Args) : {}
					const stamp = typeof a.Timestamp === 'string' ? a.Timestamp.trim() : ''
					if (a.Status !== 'Draft' || stamp.length === 0) {
						return {
							refusal: `The voucher is not a draft (status: ${typeof a.Status === 'string' ? a.Status : 'unknown'}). Dinero would book an offset entry instead of deleting it, so nothing was deleted. Correct a booked voucher with a counter-posting.`,
						}
					}
					return { body: { Timestamp: stamp } }
				},
			},
		}
	}

	const invoice = text(args, 'invoiceGuid')
	if (!invoice || !GUID.test(invoice)) return 'invoiceGuid must be the guid of a sales invoice.'
	const base = `/v1/${org}/invoices/${invoice}`
	switch (tool) {
		case 'send_invoice_email':
			return { method: 'POST', path: `${base}/email`, body: mailBody(args) }
		case 'send_invoice_reminder_email':
			return { method: 'POST', path: `${base}/reminders/email`, body: mailBody(args) }
		case 'add_invoice_reminder': {
			const date = text(args, 'date')
			if (!date || !ISO_DATE.test(date)) return 'date must be YYYY-MM-DD.'
			return {
				method: 'POST',
				path: `${base}/reminders`,
				body: {
					Timestamp: text(args, 'timestamp'),
					Date: date,
					Title: text(args, 'title'),
					Description: text(args, 'description'),
					WithDebtCollectionWarning: flag(args, 'withDebtCollectionWarning') ?? false,
					WithFee: flag(args, 'withFee') ?? false,
					WithInterestFee: flag(args, 'withInterestFee') ?? false,
					WithCompensationFee: flag(args, 'withCompensationFee') ?? false,
				},
			}
		}
		case 'book_invoice_reminder': {
			const id = text(args, 'reminderId')
			if (!id || !/^[A-Za-z0-9-]+$/.test(id))
				return 'reminderId must be the id add_invoice_reminder returned.'
			return {
				method: 'POST',
				path: `${base}/reminders/${id}/book`,
				body: { Timestamp: text(args, 'timestamp') },
			}
		}
		default:
			return `${tool} is not a Dinero bridge tool.`
	}
}

const UNREACHABLE = {
	isError: true,
	text: 'Dinero could not be reached. Read the document again before you retry: the call may or may not have gone through.',
}

/**
 * Makes one bridge call against Dinero's public API. Never throws: a refusal, an unreachable
 * Dinero or an error answer comes back as an error result the agent can read. The answer's text
 * is Dinero's own, cut to a size that fits a tool result.
 */
export async function callDineroBridge(
	tool: string,
	args: unknown,
	authorization: string,
	fetchImpl: typeof fetch = fetch,
): Promise<BridgeResult> {
	const call = buildCall(tool, args && typeof args === 'object' ? (args as Args) : {})
	if (typeof call === 'string')
		return { isError: true, text: `${call} Nothing was sent to Dinero.` }

	const send = (method: string, path: string, query?: Record<string, string>, body?: unknown) => {
		const qs = query ? `?${new URLSearchParams(query).toString()}` : ''
		return fetchImpl(`${DINERO_API_URL}${path}${qs}`, {
			method,
			headers: {
				Authorization: authorization,
				...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			redirect: 'manual',
			signal: AbortSignal.timeout(API_TIMEOUT_MS),
		})
	}

	let body = call.body
	let voucherBefore: unknown
	const withBefore = (result: BridgeResult): BridgeResult =>
		voucherBefore === undefined ? result : { ...result, voucherBefore }
	if (call.preflight) {
		let read: Response
		try {
			read = await send('GET', call.preflight.path)
		} catch {
			return {
				isError: true,
				text: `${UNREACHABLE.text} Nothing was ${call.method === 'DELETE' ? 'deleted' : 'changed'}.`,
			}
		}
		const readText = await read.text().catch(() => '')
		if (!read.ok) {
			return {
				isError: true,
				text: `Dinero could not show the voucher (HTTP ${read.status}), so nothing was changed: ${readText.slice(0, RESULT_LIMIT)}`,
			}
		}
		let parsed: unknown
		try {
			parsed = JSON.parse(readText)
		} catch {
			parsed = null
		}
		if (parsed && typeof parsed === 'object') voucherBefore = parsed
		const verdict = call.preflight.decide(parsed)
		if ('refusal' in verdict) return withBefore({ isError: true, text: verdict.refusal })
		body = verdict.body
	}

	let res: Response
	try {
		res = await send(call.method, call.path, call.query, body)
	} catch {
		return withBefore(UNREACHABLE)
	}
	const limit = call.limit ?? RESULT_LIMIT
	const full = await res.text().catch(() => '')
	const cut = call.limit !== undefined && full.length > limit
	const answer = full.slice(0, limit)
	if (res.ok) {
		if (cut) {
			return withBefore({
				isError: false,
				text: `${answer}\n\n[Cut at ${limit} characters: the answer is longer. Ask for a shorter date range.]`,
			})
		}
		return withBefore({
			isError: false,
			text: answer || `Dinero accepted ${tool} (HTTP ${res.status}).`,
		})
	}
	return withBefore({
		isError: true,
		text: `Dinero refused ${tool} (HTTP ${res.status}): ${answer}`,
	})
}
