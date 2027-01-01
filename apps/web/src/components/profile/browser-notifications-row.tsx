import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { useWebPush } from '@/hooks/use-web-push'
import { errorSentence } from '@/lib/error-sentence'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

/**
 * The control half of the "Browser notifications" row (the label and section live in
 * profile-view.tsx). It is per browser, not per account: turning it on subscribes only this
 * browser. The Profile section is hidden while `useWebPush().state` is `unavailable`, so the
 * control never appears where it cannot work.
 */
export function BrowserNotificationsToggle() {
	const { t } = useTranslation('leftovers')
	const { state, isLoading, enable, disable } = useWebPush()
	const pending = isLoading || enable.isPending || disable.isPending
	const blockedHintId = useId()

	function toggle(next: boolean) {
		if (next) {
			enable.mutate(undefined, {
				onSuccess: (outcome) => {
					if (outcome === 'denied') {
						toast.error(t('home.profile.notifications.blocked'))
					} else if (outcome === 'subscribed') {
						toast.success(t('home.profile.notifications.on'))
					}
				},
				onError: (err) =>
					toast.error(errorSentence(err, t('home.profile.notifications.turnOnFailed'))),
			})
		} else {
			disable.mutate(undefined, {
				onSuccess: () => toast.success(t('home.profile.notifications.off')),
				onError: (err) =>
					toast.error(errorSentence(err, t('home.profile.notifications.turnOffFailed'))),
			})
		}
	}

	return (
		<>
			{state === 'blocked' && (
				<span
					id={blockedHintId}
					className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground"
				>
					{t('home.profile.notifications.blockedHint')}
				</span>
			)}
			{pending && <Spinner className="size-3.5" />}
			<Switch
				checked={state === 'on'}
				disabled={pending || state === 'blocked'}
				onCheckedChange={toggle}
				aria-label={t('home.profile.notifications.label')}
				aria-describedby={state === 'blocked' ? blockedHintId : undefined}
			/>
		</>
	)
}
