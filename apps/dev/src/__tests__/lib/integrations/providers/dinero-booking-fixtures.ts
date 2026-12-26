/**
 * Real answers from Dinero's own server for the Vaerksted organization, read on 25 Dec 2026
 * (read only, nothing booked). Kept as text, because that is what the gateway receives.
 */

/**
 * Voucher 179, Anthropic 8 Jul, as get_purchase_voucher shows it. The voucher is booked now, so
 * Dinero reports it as Overdue and with its number; before the booking on 22 Dec it was a Draft
 * with no number. The content is the one the flow saved on 21 Dec (CreatePurchaseVoucher, kind
 * Credit, no deposit account, event 2466292): a credit purchase, so Dinero posted it on 63000
 * Kreditorer, while the line says the owner paid on a private card. It belonged on 63100.
 */
export const VOUCHER_179_DRAFT = JSON.stringify({
	voucherGuid: 'a4cf2618-6408-1494-14de-018287d79bbf',
	timestamp: '0000000032E3358B',
	status: 'Draft',
	fileGuid: 'wrgawrs1vhq4uq41hhucs6g4t09dsogh',
	voucherDate: '2026-07-08',
	paymentDate: '2026-07-08',
	regionKey: 'EU',
	purchaseType: 'credit',
	lines: [
		{
			description:
				'Anthropic Ireland, Claude Max, EUR 180.00 (kort 1.372,31 kr). Betalt privat af ejer med Bank Norwegian-kort, udlæg. Kvittering videresendt 9 jul, ligger som bilag-09-juli-26.',
			vatCode: 'IEUY',
			accountNumber: 7320,
			amountExclVat: 180,
			amountInclVat: 180,
			vatAmount: 0,
		},
	],
	currencyKey: 'EUR',
})

/** Anthropic 21 Dec, a cash purchase on 55000, paid from the company card (a real draft). */
export const VOUCHER_ANTHROPIC_DEC_CASH = JSON.stringify({
	voucherGuid: 'fe11d88a-5f36-a9c3-e290-fe794f9eaa6a',
	timestamp: '0000000032FC7E17',
	status: 'Draft',
	fileGuid: 'xq0jj6lvv3l3i16ni5ws8zmkv9hjy2j4',
	voucherDate: '2026-12-21',
	paymentDate: '2026-12-21',
	regionKey: 'EU',
	purchaseType: 'cash',
	lines: [
		{
			description: 'Anthropic Claude, kvittering 2677-7334-8155',
			vatCode: 'IEUY',
			accountNumber: 7320,
			amountExclVat: 538.35,
			amountInclVat: 538.35,
			vatAmount: 0,
		},
	],
	depositAccountNumber: 55000,
	currencyKey: 'DKK',
})

/** The accounts these vouchers touch, as get_chart_of_accounts lists them. */
export const CHART = JSON.stringify([
	{ accountNumber: 55000, name: 'Danske Bank Erhvervskonti', category: 'Liquid Assets' },
	{ accountNumber: 63100, name: 'Udlæg ansatte og ejer', category: 'Short Term Debt' },
	{ accountNumber: 63000, name: 'Kreditorer, ubetalte regninger', category: 'Short Term Debt' },
	{ accountNumber: 64040, name: 'Moms af ydelser fra udlandet', category: 'Vat Due' },
	{ accountNumber: 64060, name: 'Købsmoms (indgående moms)', category: 'Vat Due' },
	{ accountNumber: 7320, name: 'Køb af software', category: 'Administration Expenses' },
	{ accountNumber: 2200, name: 'Ydelseskøb verden', category: 'Variable Expenses' },
])

/** The company bank lines around 21 Dec that name Anthropic (SearchBankTransactions, trimmed). */
export const BANK_ANTHROPIC_DEC = JSON.stringify({
	bankTransactions: [
		{
			date: '2026-12-23T00:00:00.0000001',
			amount: -538.35,
			currency: 'DKK',
			originalText: 'ANTHROPIC* CLAUDE SU',
			details: { originalAmount: 72.01, originalCurrency: 'EUR' },
			isReconciled: false,
			supplierMatches: [{ name: 'Anthropic Ireland Limited' }],
		},
		{
			date: '2026-12-23T00:00:00',
			amount: -134.57,
			currency: 'DKK',
			originalText: 'ANTHROPIC* CLAUDE SU',
			details: { originalAmount: 18.0, originalCurrency: 'EUR' },
			isReconciled: false,
			supplierMatches: [{ name: 'Anthropic Ireland Limited' }],
		},
	],
	moreResults: false,
})

/** No company bank line around 8 Jul names Anthropic: the owner paid on a private card. */
export const BANK_NONE = JSON.stringify({ bankTransactions: [], moreResults: false })

/** What list_vouchers showed for voucher 179 (posted entries), the supplier's earlier voucher. */
export const ENTRIES_VOUCHER_179 = JSON.stringify([
	{
		voucherNumber: 179,
		accountNumber: 7320,
		accountName: 'Køb af software',
		date: '2026-07-08',
		text: 'Anthropic Ireland, Claude Max, EUR 180.00 (kort 1.372,31 kr). Betalt privat af ejer med Bank Norwegian-kort, udlæg.',
		amount: 1345.43,
		type: 'Normal',
	},
	{
		voucherNumber: 179,
		accountNumber: 63000,
		accountName: 'Kreditorer, ubetalte regninger',
		date: '2026-07-08',
		text: 'Anthropic Ireland, Claude Max, EUR 180.00 (kort 1.372,31 kr). Betalt privat af ejer med Bank Norwegian-kort, udlæg.',
		amount: -1345.43,
		type: 'Normal',
	},
	{
		voucherNumber: 179,
		accountNumber: 64040,
		accountName: 'Moms af ydelser fra udlandet',
		date: '2026-07-08',
		text: 'Anthropic Ireland, Claude Max, EUR 180.00 (kort 1.372,31 kr). Betalt privat af ejer med Bank Norwegian-kort, udlæg.',
		amount: -336.36,
		type: 'Normal',
	},
	{
		voucherNumber: 179,
		accountNumber: 64060,
		accountName: 'Købsmoms (indgående moms)',
		date: '2026-07-08',
		text: 'Anthropic Ireland, Claude Max, EUR 180.00 (kort 1.372,31 kr). Betalt privat af ejer med Bank Norwegian-kort, udlæg.',
		amount: 336.36,
		type: 'Normal',
	},
])
