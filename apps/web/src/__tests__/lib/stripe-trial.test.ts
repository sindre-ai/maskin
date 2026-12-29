import { stripeTrialNotice } from '@/lib/stripe-trial'

// 31 Dec 2026 10:52 UTC is 11:52 in Copenhagen (CET).
const ENDS_AT = Date.UTC(2026, 11, 31, 10, 52) / 1000

describe('stripeTrialNotice', () => {
	it('names the end date in Copenhagen time and the first charge with and without VAT', () => {
		const notice = stripeTrialNotice({
			ends_at: ENDS_AT,
			first_charge: { amount_minor: 109_625, amount_excl_tax_minor: 87_700, currency: 'dkk' },
		})
		expect(notice.title).toContain('31 Dec 2026')
		expect(notice.title).toContain('11:52')
		expect(notice.charge).toContain('1.096,25')
		expect(notice.charge).toContain('incl. VAT')
		expect(notice.charge).toContain('877,00')
		expect(notice.charge).toContain('ex VAT')
	})

	it('says before VAT when Stripe added no VAT', () => {
		const notice = stripeTrialNotice({
			ends_at: ENDS_AT,
			first_charge: { amount_minor: 87_700, amount_excl_tax_minor: 87_700, currency: 'dkk' },
		})
		expect(notice.charge).toContain('before VAT')
		expect(notice.charge).not.toContain('incl. VAT')
	})

	it('shows only the date when no charge is known', () => {
		const notice = stripeTrialNotice({ ends_at: ENDS_AT, first_charge: null })
		expect(notice.title).toContain('31 Dec 2026')
		expect(notice.charge).toBeNull()
	})
})
