/**
 * One line shown next to Full on a provider's access picker, for the providers where Full does
 * something a person cannot undo. Keyed by provider name. A provider with no entry shows no line.
 */
export const PROVIDER_FULL_ACCESS_NOTE: Readonly<Record<string, string>> = {
	dinero:
		'Full lets the agent book vouchers. A booked voucher is only reversed by a counter-posting.',
}
