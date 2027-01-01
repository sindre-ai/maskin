import type { BillingUsageResponse } from '@/lib/api'
import i18n from '@/lib/i18n'

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * What the left-nav trial card says, or null when no card should show.
 *
 * `period_resets_in_ms` is the time left in the current billing period. On the
 * trial plan the period IS the trial (the expiry banner reads it the same way:
 * 0 means the trial has ended), so it is a usable end. Any other plan, or an
 * already-expired trial (the banner owns that state), yields null.
 */
export function trialCardState(
	usage: Pick<BillingUsageResponse, 'plan' | 'period_resets_in_ms'> | undefined,
): { title: string; left: string } | null {
	if (!usage || usage.plan !== 'trial') return null
	const ms = usage.period_resets_in_ms
	if (ms == null || ms <= 0) return null
	const days = Math.ceil(ms / DAY_MS)
	if (days <= 1 && ms < DAY_MS) {
		return {
			title: i18n.t('area:billing.trial.endsToday'),
			left: i18n.t('area:billing.trial.leftToday'),
		}
	}
	return {
		title: i18n.t('area:billing.trial.endsIn', { count: days }),
		left: i18n.t('area:billing.trial.daysLeft', { count: days }),
	}
}

/**
 * The trial as a category for analytics: `active` while the trial period runs, `ended`
 * once it is over, `none` on any other plan. Null when billing has not loaded.
 */
export function trialStateOf(
	usage: Pick<BillingUsageResponse, 'plan' | 'period_resets_in_ms'> | undefined,
): 'active' | 'ended' | 'none' | null {
	if (!usage) return null
	if (usage.plan !== 'trial') return 'none'
	return usage.period_resets_in_ms === 0 ? 'ended' : 'active'
}
