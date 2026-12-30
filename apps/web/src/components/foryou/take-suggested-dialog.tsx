import { Button } from '@/components/ui/button'
import {
	ResponsiveDialog,
	ResponsiveDialogContent,
	ResponsiveDialogDescription,
	ResponsiveDialogFooter,
	ResponsiveDialogHeader,
	ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { useTranslation } from 'react-i18next'

export interface SuggestedTarget {
	key: string
	title: string
	optionLabel: string
}

interface TakeSuggestedDialogProps {
	targets: readonly SuggestedTarget[]
	/** Cards left out because their suggested option sends a message. */
	leftOut: number
	onConfirm: () => void
	onCancel: () => void
}

/**
 * The step before "Take every suggested option" posts anything: what will be
 * answered, card by card, so a bulk tap is never a blind one. Options that send
 * a message are not part of the bulk path; those are approved on the card, where
 * the recipient is visible.
 */
export function TakeSuggestedDialog({
	targets,
	leftOut,
	onConfirm,
	onCancel,
}: TakeSuggestedDialogProps) {
	const { t } = useTranslation('objects')
	return (
		<ResponsiveDialog open onOpenChange={(open) => !open && onCancel()}>
			<ResponsiveDialogContent>
				<ResponsiveDialogHeader>
					<ResponsiveDialogTitle>{t('foryou.takeSuggested.title')}</ResponsiveDialogTitle>
					<ResponsiveDialogDescription>
						{t('foryou.takeSuggested.gets', { count: targets.length })}
						{leftOut > 0 ? ` ${t('foryou.takeSuggested.leftOut', { count: leftOut })}` : ''}
					</ResponsiveDialogDescription>
				</ResponsiveDialogHeader>
				<ul className="flex max-h-64 flex-col gap-2 overflow-y-auto text-[13px]">
					{targets.map((target) => (
						<li key={target.key} className="flex flex-col">
							<span className="text-foreground">{target.title}</span>
							<span className="text-muted-foreground">{target.optionLabel}</span>
						</li>
					))}
				</ul>
				<ResponsiveDialogFooter>
					<Button variant="outline" onClick={onCancel}>
						{t('shared:action.cancel')}
					</Button>
					<Button onClick={onConfirm}>
						{t('foryou.takeSuggested.confirm', { count: targets.length })}
					</Button>
				</ResponsiveDialogFooter>
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}
