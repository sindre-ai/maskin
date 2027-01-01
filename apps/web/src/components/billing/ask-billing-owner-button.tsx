import { Button } from '@/components/ui/button'
import { useAskBillingOwner } from '@/hooks/use-billing'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

/**
 * Stands in for the "Choose a plan" / "Change plan" button when the person cannot buy. The server
 * decides who sees it (the usage read carries ask_owner only for a plain member in a workspace with
 * the ask-billing-owner flag), so the banners just check that field. One tap tells the billing
 * owner and the admins; a second tap in the same period changes nothing, so the button turns into
 * a plain "Asked" line once it has gone.
 */
export function AskBillingOwnerButton({
	workspaceId,
	ownerName,
}: {
	workspaceId: string
	ownerName: string | null
}) {
	const { t } = useTranslation('area')
	const ask = useAskBillingOwner(workspaceId)
	const firstName = ownerName?.trim().split(/\s+/)[0]

	if (ask.isSuccess) {
		return (
			<output className="shrink-0 text-sm text-muted-foreground">
				{firstName
					? t('billing.askOwner.askedName', { name: firstName })
					: t('billing.askOwner.asked')}
			</output>
		)
	}
	return (
		<Button
			size="sm"
			variant="outline"
			className="shrink-0"
			disabled={ask.isPending}
			onClick={() =>
				ask.mutate(undefined, {
					onError: (err) => toast.error(err.message || t('billing.askOwner.failed')),
				})
			}
		>
			{ask.isPending
				? t('billing.askOwner.asking')
				: firstName
					? t('billing.askOwner.askName', { name: firstName })
					: t('billing.askOwner.askOwner')}
		</Button>
	)
}
