import { FormError } from '@/components/shared/form-error'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { type DriveDisconnectScope, remainingProviders } from '@/lib/drive-disconnect'
import i18n from '@/lib/i18n'
import { X } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

const SERVICE_KEYS: Record<string, string> = {
	gmail: 'tools.drive.service.gmail',
	'google-calendar': 'tools.drive.service.calendar',
	'google-meet': 'tools.drive.service.meet',
	'google-drive': 'tools.drive.service.drive',
}

/** "Gmail, Calendar and Meet", in the reader's language. Empty for no services. */
export function driveServiceList(providers: readonly string[]): string {
	const labels = providers.map((p) => (SERVICE_KEYS[p] ? i18n.t(`area:${SERVICE_KEYS[p]}`) : p))
	if (labels.length <= 1) return labels.join('')
	return i18n.t('area:tools.drive.service.list_and', {
		items: labels.slice(0, -1).join(', '),
		last: labels[labels.length - 1],
	})
}

/** The line shown after a disconnect: what was removed, then what is still connected. */
export function driveDisconnectCallout(
	scope: DriveDisconnectScope,
	name: string,
	remaining: readonly string[],
): string {
	const lead = i18n.t(`area:tools.drive.callout.${scope}`, { name })
	if (remaining.length === 0) return lead
	const rest = i18n.t('area:tools.drive.callout.still_connected', {
		count: remaining.length,
		services: driveServiceList(remaining),
	})
	return `${lead} ${rest}`
}

/** The Disconnect Drive modal: a native dialog (focus trap and Escape come from
 *  showModal), three radios in a radiogroup with Drive only preselected, a primary
 *  button whose label follows the radio and is announced politely, and a callout
 *  naming what stays connected. Mount it only while a human is selected; it opens
 *  on mount and the page unmounts it on close. */
export function DisconnectDriveModal({
	name,
	connected,
	pending,
	failed,
	onCancel,
	onConfirm,
}: {
	name: string
	/** The human's connected Google-family providers, from their live rows. */
	connected: readonly string[]
	pending: boolean
	failed: boolean
	onCancel: () => void
	onConfirm: (scope: DriveDisconnectScope) => void
}) {
	const { t } = useTranslation('area')
	const dialogRef = useRef<HTMLDialogElement | null>(null)
	const [scope, setScope] = useState<DriveDisconnectScope>('drive')
	const titleId = useId()
	const bodyId = useId()
	const groupId = useId()

	useEffect(() => {
		const dialog = dialogRef.current
		if (dialog && !dialog.open) dialog.showModal()
	}, [])

	const options: { value: DriveDisconnectScope; label: string; hint: string; chip?: string }[] = [
		{
			value: 'drive',
			label: t('tools.drive.disconnect.option_drive'),
			hint: t('tools.drive.disconnect.option_drive_hint', { name }),
		},
		{
			value: 'drive-meet',
			label: t('tools.drive.disconnect.option_drive_meet'),
			hint: t('tools.drive.disconnect.option_drive_meet_hint'),
			chip: t('tools.drive.disconnect.option_drive_meet_chip'),
		},
		{
			value: 'google',
			label: t('tools.drive.disconnect.option_google', { name }),
			hint: t('tools.drive.disconnect.option_google_hint', { name }),
		},
	]

	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: Escape is the native dialog cancel event (onCancel); the backdrop click is a pointer-only convenience on top of it
		<dialog
			ref={dialogRef}
			className="m-auto w-[min(28rem,92vw)] rounded-lg border border-border bg-card p-0 text-foreground backdrop:bg-black/50"
			aria-labelledby={titleId}
			aria-describedby={bodyId}
			// Escape fires cancel before close; hold it while the disconnect is running.
			onCancel={(e) => {
				e.preventDefault()
				if (!pending) onCancel()
			}}
			// A click on the backdrop lands on the dialog element itself.
			onClick={(e) => {
				if (e.target === dialogRef.current && !pending) onCancel()
			}}
			data-testid="disconnect-drive-modal"
		>
			<div className="space-y-4 p-6">
				<div className="flex items-start justify-between gap-4">
					<h3 id={titleId} className="text-lg font-semibold text-foreground">
						{t('tools.drive.disconnect.title', { name })}
					</h3>
					<button
						type="button"
						onClick={onCancel}
						disabled={pending}
						className="text-muted-foreground hover:text-foreground"
						aria-label={t('shared:action.close')}
					>
						<X className="h-4 w-4" aria-hidden="true" />
					</button>
				</div>
				<p id={bodyId} className="text-sm text-muted-foreground">
					{t('tools.drive.disconnect.body', { name, services: driveServiceList(connected) })}
				</p>
				<fieldset role="radiogroup" aria-labelledby={groupId} className="space-y-2">
					<legend id={groupId} className="sr-only">
						{t('tools.drive.disconnect.legend')}
					</legend>
					{options.map((option) => (
						<label
							key={option.value}
							className="flex cursor-pointer items-start gap-2 rounded-md border border-border bg-bg-surface p-3 has-[:checked]:border-primary"
						>
							<input
								type="radio"
								name="disconnect-drive-scope"
								value={option.value}
								checked={scope === option.value}
								onChange={() => setScope(option.value)}
								disabled={pending}
								className="mt-1"
							/>
							<span className="text-sm">
								<span className="block font-medium text-foreground">{option.label}</span>
								<span className="block text-xs text-muted-foreground">{option.hint}</span>
								{option.chip && (
									<span className="mt-1.5 inline-block whitespace-nowrap rounded-sm bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
										{option.chip}
									</span>
								)}
							</span>
						</label>
					))}
				</fieldset>
				<p className="text-xs text-muted-foreground" data-testid="disconnect-maskin-only-note">
					{t('tools.drive.disconnect.note')}
				</p>
				<div
					className="rounded-md border border-border bg-bg-surface p-3 text-xs text-muted-foreground"
					data-testid="disconnect-stays-callout"
				>
					{remainingProviders(connected, scope).length > 0
						? t('tools.drive.disconnect.stays', {
								services: driveServiceList(remainingProviders(connected, scope)),
							})
						: t('tools.drive.disconnect.stays_none')}
				</div>
				{failed && (
					<div role="alert">
						<FormError error={t('tools.drive.disconnect.error')} />
					</div>
				)}
				<div className="flex justify-end gap-2">
					<Button variant="ghost" onClick={onCancel} disabled={pending}>
						{t('shared:action.cancel')}
					</Button>
					<Button variant="destructive" onClick={() => onConfirm(scope)} disabled={pending}>
						{pending && <Spinner aria-hidden="true" />}
						<span aria-live="polite">{t(`tools.drive.disconnect.confirm_${scope}`)}</span>
					</Button>
				</div>
			</div>
		</dialog>
	)
}
