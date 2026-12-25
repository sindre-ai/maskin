import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ApiError, api } from '@/lib/api'
import { cn } from '@/lib/cn'
import { PILL_BUTTON } from '@/lib/pill-button'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/reset-password')({
	validateSearch: (search: Record<string, unknown>) => ({
		// Left out when absent, so clearing it from the address leaves no empty "?token=" behind.
		token: typeof search.token === 'string' && search.token ? search.token : undefined,
	}),
	head: () => ({
		meta: [
			{ title: 'Choose a new password — Maskin' },
			// Nothing on this page should hand the URL, and so the token, to another site.
			{ name: 'referrer', content: 'no-referrer' },
		],
	}),
	component: ResetPasswordPage,
})

// The reset email links to /reset-password?token=…; the token is the only credential on the page,
// so it is never rendered or logged, only sent to the one reset call below. The page keeps it in
// state and drops it from the address bar right after load, so it does not linger in the URL.

// Same floor as signup.
const MIN_PASSWORD_LENGTH = 8

function ResetPasswordPage() {
	const { t } = useTranslation('leftovers')
	const { token: urlToken } = Route.useSearch()
	const [token] = useState(urlToken ?? '')
	const navigate = useNavigate()
	const [password, setPassword] = useState('')
	const [confirm, setConfirm] = useState('')
	const [error, setError] = useState('')
	const [loading, setLoading] = useState(false)

	useEffect(() => {
		if (urlToken) {
			void navigate({ to: '/reset-password', search: { token: undefined }, replace: true })
		}
	}, [urlToken, navigate])

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		if (password.length < MIN_PASSWORD_LENGTH) {
			setError(t('entry.reset.tooShort', { min: MIN_PASSWORD_LENGTH }))
			return
		}
		if (password !== confirm) {
			setError(t('entry.reset.mismatch'))
			return
		}
		setLoading(true)
		try {
			await api.auth.resetPassword({ token, password })
			await navigate({ to: '/login', search: {} })
		} catch (err) {
			setError(
				err instanceof ApiError && err.status === 400
					? t('entry.reset.invalidLink')
					: t('entry.reset.error'),
			)
		} finally {
			setLoading(false)
		}
	}

	return (
		<div className="flex min-h-screen items-center justify-center px-4">
			<div className="w-full max-w-sm space-y-6">
				<div className="text-center">
					<h1 className="text-[26px] font-bold tracking-tight">{t('entry.reset.title')}</h1>
					<p className="mt-1 text-sm text-muted-foreground">{t('entry.reset.intro')}</p>
				</div>

				{token ? (
					<form onSubmit={handleSubmit} className="space-y-4">
						<div>
							<Label className="mb-1 text-[13px] font-semibold text-foreground">
								{t('entry.reset.newPassword')}
							</Label>
							<Input
								type="password"
								value={password}
								onChange={(e) => {
									setPassword(e.target.value)
									setError('')
								}}
								placeholder={t('entry.reset.newPlaceholder')}
								autoComplete="new-password"
								autoFocus
							/>
						</div>
						<div>
							<Label className="mb-1 text-[13px] font-semibold text-foreground">
								{t('entry.reset.confirm')}
							</Label>
							<Input
								type="password"
								value={confirm}
								onChange={(e) => {
									setConfirm(e.target.value)
									setError('')
								}}
								placeholder={t('entry.reset.confirmPlaceholder')}
								autoComplete="new-password"
							/>
						</div>

						{error && <p className="text-xs text-error">{error}</p>}

						<Button type="submit" disabled={loading} className={cn(PILL_BUTTON, 'w-full')}>
							{loading ? t('entry.reset.saving') : t('entry.reset.save')}
						</Button>
					</form>
				) : (
					<p className="text-center text-sm text-muted-foreground">{t('entry.reset.incomplete')}</p>
				)}

				<p className="text-center text-xs text-muted-foreground">
					<Link to="/forgot-password" className="text-primary hover:text-primary-hover">
						{t('entry.reset.newLink')}
					</Link>
					{' · '}
					<Link to="/login" className="text-primary hover:text-primary-hover">
						{t('entry.reset.back')}
					</Link>
				</p>
			</div>
		</div>
	)
}
