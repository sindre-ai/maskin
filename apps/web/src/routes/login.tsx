import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useAuth } from '@/hooks/use-auth'
import { cn } from '@/lib/cn'
import { PILL_BUTTON } from '@/lib/pill-button'
import { safeInternalPath } from '@/lib/safe-redirect'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/login')({
	// Where to go after logging in, when a page sent the person here (the Skjald connect page).
	validateSearch: (search: Record<string, unknown>): { redirect?: string } => {
		const redirect = safeInternalPath(search.redirect)
		return redirect ? { redirect } : {}
	},
	head: () => ({
		meta: [
			{ title: 'Log in to Maskin — Open-source AI-native workspace' },
			{
				name: 'description',
				content:
					'Sign in to your Maskin workspace to run bets, flows, and agents that make your company AI-native.',
			},
		],
	}),
	component: LoginPage,
})

function LoginPage() {
	const { t } = useTranslation()
	const { login } = useAuth()
	const { redirect } = Route.useSearch()
	const [email, setEmail] = useState('')
	const [password, setPassword] = useState('')
	const [error, setError] = useState('')
	const [loading, setLoading] = useState(false)

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		if (!email.trim()) {
			setError(t('login.emailRequired'))
			return
		}
		if (!password) {
			setError(t('login.passwordRequired'))
			return
		}
		setLoading(true)
		try {
			await login({ email: email.trim(), password }, redirect)
		} catch (err) {
			setError(err instanceof Error ? err.message : t('login.failed'))
		} finally {
			setLoading(false)
		}
	}

	return (
		<div className="flex min-h-screen items-center justify-center px-4">
			<div className="w-full max-w-sm space-y-6">
				<div className="text-center">
					<h1 className="text-[26px] font-bold tracking-tight">{t('login.welcome')}</h1>
					<p className="mt-1 text-sm text-muted-foreground">
						{redirect?.startsWith('/oauth/authorize')
							? t('login.connectApp')
							: t('login.withEmail')}
					</p>
				</div>

				<form onSubmit={handleSubmit} className="space-y-4">
					<div>
						<Label className="mb-1 text-[13px] font-semibold text-foreground">
							{t('login.email')}
						</Label>
						<Input
							type="email"
							value={email}
							onChange={(e) => {
								setEmail(e.target.value)
								setError('')
							}}
							placeholder="you@example.com"
							autoFocus
						/>
					</div>

					<div>
						<Label className="mb-1 text-[13px] font-semibold text-foreground">
							{t('login.password')}
						</Label>
						<Input
							type="password"
							value={password}
							onChange={(e) => {
								setPassword(e.target.value)
								setError('')
							}}
							placeholder={t('login.passwordPlaceholder')}
						/>
						<div className="mt-1.5 text-right text-xs">
							<Link to="/forgot-password" className="text-muted-foreground hover:text-foreground">
								{t('login.forgot')}
							</Link>
						</div>
					</div>

					{error && <p className="text-xs text-error">{error}</p>}

					<Button type="submit" disabled={loading} className={cn(PILL_BUTTON, 'w-full')}>
						{loading ? t('login.signingIn') : t('login.signIn')}
					</Button>
				</form>

				<div className="space-y-1 text-center text-xs text-muted-foreground">
					<p>
						{t('login.noAccount')}{' '}
						<Link
							to="/signup"
							search={{ redirect }}
							className="text-primary hover:text-primary-hover"
						>
							{t('login.signUp')}
						</Link>
					</p>
					{redirect && <p>{t('login.askInvite')}</p>}
				</div>
			</div>
		</div>
	)
}
