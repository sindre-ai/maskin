import { useFeatureFlag } from '@/hooks/use-feature-flag'
import type { BillingUsageResponse } from '@/lib/api'

/**
 * Flag stop-screen-topup. True when a stop screen should offer "Buy usage credits" next to the plan change: the flag is on
 * for this person and the server says this workspace can buy a top-up (every plan but Enterprise,
 * once the usage credits price is set). Off keeps the screens as they were.
 */
export function useTopUpOffer(
	usage: Pick<BillingUsageResponse, 'credit_topup_available'> | undefined,
): boolean {
	const flagOn = useFeatureFlag('stop-screen-topup')
	return flagOn && usage?.credit_topup_available === true
}
