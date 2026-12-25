import { FormError } from '@/components/shared/form-error'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
	ResponsiveDialog,
	ResponsiveDialogContent,
	ResponsiveDialogDescription,
	ResponsiveDialogFooter,
	ResponsiveDialogHeader,
	ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { useBuyCredits } from '@/hooks/use-billing'
import { cn } from '@/lib/cn'
import {
	CREDIT_TOPUP_MAX_DKK,
	CREDIT_TOPUP_MIN_DKK,
	CREDIT_TOPUP_PRESETS_DKK,
	formatKroner,
} from '@maskin/shared'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

interface BuyCreditsDialogProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	workspaceId: string
}

/** The amount being bought is the one place a kroner figure is shown: it is a price, not usage. */
export function BuyCreditsDialog({ open, onOpenChange, workspaceId }: BuyCreditsDialogProps) {
	const { t } = useTranslation('area')
	const buyCredits = useBuyCredits(workspaceId)
	const [amount, setAmount] = useState<number>(CREDIT_TOPUP_PRESETS_DKK[1])

	// Reset to the default preset + clear any prior error each time the dialog opens.
	// biome-ignore lint/correctness/useExhaustiveDependencies: mutation handle is stable; including it would rerun this on every render
	useEffect(() => {
		if (open) {
			setAmount(CREDIT_TOPUP_PRESETS_DKK[1])
			buyCredits.reset()
		}
	}, [open])

	const valid =
		Number.isInteger(amount) && amount >= CREDIT_TOPUP_MIN_DKK && amount <= CREDIT_TOPUP_MAX_DKK

	const handleBuy = () => {
		if (!valid) return
		const base = window.location.href.split('?')[0]
		buyCredits.mutate(
			{
				amount_dkk: amount,
				success_url: `${base}?billing=credit_success`,
				cancel_url: `${base}?billing=credit_cancel`,
			},
			{
				onSuccess: ({ url }) => {
					window.location.href = url
				},
			},
		)
	}

	return (
		<ResponsiveDialog open={open} onOpenChange={onOpenChange}>
			<ResponsiveDialogContent>
				<ResponsiveDialogHeader>
					<ResponsiveDialogTitle>{t('billing.buy.title')}</ResponsiveDialogTitle>
					<ResponsiveDialogDescription>{t('billing.buy.description')}</ResponsiveDialogDescription>
				</ResponsiveDialogHeader>

				<div className="space-y-3">
					<div className="flex flex-wrap gap-2">
						{CREDIT_TOPUP_PRESETS_DKK.map((preset) => (
							<Button
								key={preset}
								type="button"
								size="sm"
								variant={amount === preset ? 'default' : 'outline'}
								onClick={() => setAmount(preset)}
							>
								{formatKroner(preset)}
							</Button>
						))}
					</div>

					<div>
						<Label htmlFor="credit-amount" className="mb-1">
							{t('billing.buy.amountLabel')}
						</Label>
						<Input
							id="credit-amount"
							type="number"
							min={CREDIT_TOPUP_MIN_DKK}
							max={CREDIT_TOPUP_MAX_DKK}
							step={1}
							value={Number.isFinite(amount) ? amount : ''}
							onChange={(e) => setAmount(e.target.valueAsNumber)}
							className={cn(!valid && 'border-error')}
						/>
						<p className="mt-1 text-xs text-muted-foreground">
							{t('billing.buy.minimum', { amount: formatKroner(CREDIT_TOPUP_MIN_DKK) })}
						</p>
					</div>

					<FormError
						error={
							buyCredits.isError
								? (buyCredits.error?.message ?? t('billing.error.checkout'))
								: undefined
						}
					/>
				</div>

				<ResponsiveDialogFooter>
					<Button
						variant="outline"
						onClick={() => onOpenChange(false)}
						disabled={buyCredits.isPending}
					>
						{t('shared:action.cancel')}
					</Button>
					<Button onClick={handleBuy} disabled={!valid || buyCredits.isPending}>
						{buyCredits.isPending
							? t('billing.buy.redirecting')
							: valid
								? t('billing.buy.buyAmount', { amount: formatKroner(amount) })
								: t('billing.buy.buy')}
					</Button>
				</ResponsiveDialogFooter>
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}
