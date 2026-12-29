import type { StripeTrial } from '@/lib/api'

// The trial of a paid plan that starts with a Stripe trial (see apps/dev lib/stripe-trial.ts).
// Shown in Copenhagen time: the product's first market, and the same clock Stripe's own
// receipts use for these customers.
const TRIAL_TIME_ZONE = 'Europe/Copenhagen'

function formatTrialEnd(endsAtSec: number): string {
	return new Intl.DateTimeFormat('en-GB', {
		day: 'numeric',
		month: 'short',
		year: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		hour12: false,
		timeZone: TRIAL_TIME_ZONE,
		timeZoneName: 'short',
	})
		.format(new Date(endsAtSec * 1000))
		.replace(',', '')
}

function formatMinor(amountMinor: number, currency: string): string {
	const code = currency.toUpperCase()
	try {
		return new Intl.NumberFormat(code === 'DKK' ? 'da-DK' : 'en-GB', {
			style: 'currency',
			currency: code,
		}).format(amountMinor / 100)
	} catch {
		// An unknown currency code: say the number and the code rather than nothing.
		return `${(amountMinor / 100).toFixed(2)} ${code}`
	}
}

/**
 * The two lines the Billing page shows for a Stripe trial: when it ends and what the first charge
 * is. VAT is stated the way Stripe reports it: with VAT and without when Stripe added VAT, and
 * "before VAT" when it did not (no figure is made up). Null amount means no charge is coming
 * or Stripe could not say, so only the date is shown.
 */
export function stripeTrialNotice(trial: StripeTrial): { title: string; charge: string | null } {
	const ends = formatTrialEnd(trial.ends_at)
	const charge = trial.first_charge
	if (!charge) return { title: `Trial ends ${ends}`, charge: null }
	const hasVat = charge.amount_minor !== charge.amount_excl_tax_minor
	const amount = hasVat
		? `${formatMinor(charge.amount_minor, charge.currency)} incl. VAT (${formatMinor(charge.amount_excl_tax_minor, charge.currency)} ex VAT)`
		: `${formatMinor(charge.amount_minor, charge.currency)} before VAT`
	return {
		title: `Trial ends ${ends}`,
		charge: `First charge ${amount}, taken when the trial ends.`,
	}
}
