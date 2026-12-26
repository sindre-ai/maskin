import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { PAID_PLANS, PLAN_PRICE_DKK, type PaidPlan, formatKroner } from '@maskin/shared'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

export const PLAN_NAME: Record<PaidPlan, string> = {
	starter: 'Starter',
	standard: 'Standard',
	pro: 'Pro',
	team: 'Team',
	ultra: 'Ultra',
}

/** A paid plan checkout can still sell. Team is legacy and is not offered. */
export type SellablePlan = Exclude<PaidPlan, 'team'>

/** Plans checkout can still sell. Team is legacy and is not offered. */
const SELLABLE_PLANS: SellablePlan[] = PAID_PLANS.filter(
	(plan): plan is SellablePlan => plan !== 'team',
)

/**
 * The sellable paid plans as a radio group of prices in kroner, with one button
 * for the selected plan. Price only: the included usage is not shown here
 * (design spec D2). Prices come from `PLAN_PRICE_DKK` in `@maskin/shared`.
 */
export function PlanPicker({
	current,
	pending,
	onContinue,
}: {
	/** The plan the workspace is on now, preselected. Anything else starts on Pro. */
	current: string
	pending: boolean
	onContinue: (plan: SellablePlan) => void
}) {
	const { t } = useTranslation('area')
	const [selected, setSelected] = useState<SellablePlan>(
		(SELLABLE_PLANS as readonly string[]).includes(current) ? (current as SellablePlan) : 'pro',
	)

	return (
		<div className="flex flex-col gap-3">
			<p className="text-xs text-muted-foreground">{t('billing.planPicker.priceNote')}</p>
			<RadioGroup
				value={selected}
				onValueChange={(value) => setSelected(value as SellablePlan)}
				aria-label={t('billing.action.choosePlan')}
			>
				{SELLABLE_PLANS.map((plan) => (
					<Label
						key={plan}
						htmlFor={`plan-picker-${plan}`}
						className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border px-3 py-2.5 text-sm has-[[data-state=checked]]:border-primary"
					>
						<span className="flex items-center gap-3">
							<RadioGroupItem id={`plan-picker-${plan}`} value={plan} />
							<span className="font-medium">{PLAN_NAME[plan]}</span>
						</span>
						<span className="text-muted-foreground">{formatKroner(PLAN_PRICE_DKK[plan])}</span>
					</Label>
				))}
			</RadioGroup>
			<Button className="w-full" onClick={() => onContinue(selected)} disabled={pending}>
				{pending
					? t('billing.planPicker.opening')
					: t('billing.planPicker.continueWith', { plan: PLAN_NAME[selected] })}
			</Button>
		</div>
	)
}
