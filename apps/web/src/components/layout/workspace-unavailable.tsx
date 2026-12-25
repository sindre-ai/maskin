import { RouteError } from '@/components/shared/route-error'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/hooks/use-auth'
import { useNavigate } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

/**
 * Shown by the workspace layout while the URL's workspace is not in the account's
 * list. Pending: the list is still loading. Error: the list could not load, so
 * we cannot tell whether the id is allowed. Otherwise the list loaded without the
 * id, so the account is not a member and must not sit on a placeholder forever.
 */
export function WorkspaceUnavailable({
	isPending,
	error,
	onRetry,
}: {
	isPending: boolean
	error: Error | null
	onRetry: () => void
}) {
	const { t } = useTranslation('leftovers')
	const navigate = useNavigate()
	const { logout } = useAuth()

	if (isPending) {
		return (
			<div className="flex min-h-screen items-center justify-center">
				<p className="text-sm text-muted-foreground">{t('entry.unavailable.loading')}</p>
			</div>
		)
	}

	if (error) {
		return (
			<div className="flex min-h-screen items-center justify-center">
				<RouteError error={error} onRetry={onRetry} />
			</div>
		)
	}

	return (
		<div className="flex min-h-screen items-center justify-center bg-background px-4 py-8">
			<div className="w-full max-w-sm text-center">
				<h1 className="text-[17px] font-bold text-foreground">{t('entry.unavailable.title')}</h1>
				<p className="mt-1 text-sm text-muted-foreground">{t('entry.unavailable.body')}</p>
				<div className="mt-5 flex flex-col gap-2">
					{/* The app root lands on the last or first workspace, or offers to create one. */}
					<Button type="button" onClick={() => navigate({ to: '/' })}>
						{t('entry.unavailable.switch')}
					</Button>
					<Button type="button" variant="ghost" onClick={logout}>
						{t('entry.unavailable.signOut')}
					</Button>
				</div>
			</div>
		</div>
	)
}
