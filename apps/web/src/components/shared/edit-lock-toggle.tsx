import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Switch } from '@/components/ui/switch'
import { useCanWrite } from '@/hooks/use-can-write'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { Lock } from 'lucide-react'
import { useTranslation } from 'react-i18next'

/**
 * The Lock switch on an agent or a trigger. While it is on, an agent cannot change the item: a
 * person still can. One tap saves it, there is no Save to press. This is the one place the
 * `item-lock` flag is read for the web app: off means nothing is drawn.
 */
export function EditLockToggle({
	locked,
	pending,
	onChange,
	itemLabel,
}: {
	locked: boolean
	pending: boolean
	onChange: (next: boolean) => void
	/** What is being locked, for the accessible name: "agent" or "trigger". */
	itemLabel: string
}) {
	const { t } = useTranslation('leftovers')
	const enabled = useFeatureFlag('item-lock')
	const canWrite = useCanWrite()
	if (!enabled) return null

	return (
		<ViewerTooltip>
			<div
				className="inline-flex items-center gap-2 text-[12.5px] font-medium text-muted-foreground"
				title={t('mergechat.lock.hint')}
			>
				<Lock size={13} aria-hidden />
				<span aria-hidden>{t('mergechat.lock.label')}</span>
				<Switch
					checked={locked}
					disabled={!canWrite || pending}
					onCheckedChange={onChange}
					aria-label={t('mergechat.lock.aria', { item: itemLabel })}
					className="h-5 w-9 [&>span]:h-4 [&>span]:w-4 [&>span]:data-[state=checked]:translate-x-4"
				/>
			</div>
		</ViewerTooltip>
	)
}
