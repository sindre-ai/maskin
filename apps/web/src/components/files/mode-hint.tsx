import { useTranslation } from 'react-i18next'

/** One line beside the Browse and Review control that says what the current mode does. */
export function ModeHint({ review }: { review: boolean }) {
	const { t } = useTranslation('fileview')
	return (
		<span
			aria-live="polite"
			className="mr-1 hidden whitespace-nowrap text-xs text-muted-foreground lg:inline"
			data-testid="mode-hint"
		>
			{review ? t('modeHint.review') : t('modeHint.browse')}
		</span>
	)
}
