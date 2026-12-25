import { EmailLinkSignIn } from '@/components/auth/email-link-sign-in'
import { SocialSignInButtons } from '@/components/auth/social-sign-in-buttons'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useAuth } from '@/hooks/use-auth'
import { usePasskeysAvailable } from '@/hooks/use-passkeys'
import { cn } from '@/lib/cn'
import { isPasskeyCancelled } from '@/lib/passkey-client'
import { PILL_BUTTON } from '@/lib/pill-button'
import { safeInternalPath } from '@/lib/safe-redirect'
import { SOCIAL_ERROR_MESSAGES, socialErrorMessage } from '@/lib/social-errors'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'

export const Route = createFileRoute('/login')({
	// Where to go after logging in, when a page sent the person here (the Skjald connect page).
	validateSearch: (
		search: Record<string, unknown>,
	): { redirect?: string; social_error?: string } => {
		const redirect = safeInternalPath(search.redirect)
		// Why a provider sign-in came back here. Only the reasons we send are kept.
		const social_error =
			typeof search.social_error === 'string' && search.social_error in SOCIAL_ERROR_MESSAGES
				? search.social_error
				: undefined
		return { ...(redirect && { redirect }), ...(social_error && { social_error }) }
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
	const { login, loginWithPasskey } = useAuth()
	const { redirect, social_error } = Route.useSearch()
	const [email, setEmail] = useState('')
	const [password, setPassword] = useState('')
	const [error, setError] = useState(socialErrorMessage(social_error) ?? '')
	const [loading, setLoading] = useState(false)
	// Flag passkey-sign-in: the one read on this page. Off, the page is as it was.
	const passkeysOn = usePasskeysAvailable()

	const handlePasskey = async () => {
		setError('')
		setLoading(true)
		try {
			await loginWithPasskey(redirect)
		} catch (err) {
			// Closing the device prompt is a choice, not a failure.
			if (!isPasskeyCancelled(err)) {
				setError(err instanceof Error ? err.message : 'Passkey sign-in failed')
			}
		} finally {
			setLoading(false)
		}
	}

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		if (!email.trim()) {
			setError('Email is required')
			return
		}
		if (!password) {
			setError('Password is required')
			return
		}
		setLoading(true)
		try {
			await login({ email: email.trim(), password }, redirect)
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Login failed')
		} finally {
			setLoading(false)
		}
	}

	return (
		<div className="flex min-h-screen items-center justify-center">
			<div className="w-full max-w-sm space-y-6">
				<div className="text-center">
					<h1 className="text-[26px] font-bold tracking-tight">Welcome back</h1>
					<p className="mt-1 text-sm text-muted-foreground">
						{redirect?.startsWith('/oauth/authorize')
							? 'Sign in to continue connecting your app to Maskin.'
							: 'Sign in with your email and password'}
					</p>
				</div>

				<SocialSignInButtons redirect={redirect} className={PILL_BUTTON} />

				<form onSubmit={handleSubmit} className="space-y-4">
					<div>
						<Label className="mb-1 text-[13px] font-semibold text-foreground">Email</Label>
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
						<Label className="mb-1 text-[13px] font-semibold text-foreground">Password</Label>
						<Input
							type="password"
							value={password}
							onChange={(e) => {
								setPassword(e.target.value)
								setError('')
							}}
							placeholder="Your password"
						/>
						<div className="mt-1.5 text-right text-xs">
							<Link to="/forgot-password" className="text-muted-foreground hover:text-foreground">
								Forgot password?
							</Link>
						</div>
					</div>

					{error && <p className="text-xs text-error">{error}</p>}

					<Button type="submit" disabled={loading} className={cn(PILL_BUTTON, 'w-full')}>
						{loading ? 'Signing in...' : 'Sign in'}
					</Button>
					{passkeysOn && (
						<Button
							type="button"
							variant="outline"
							disabled={loading}
							onClick={handlePasskey}
							className={cn(PILL_BUTTON, 'w-full')}
						>
							Sign in with a passkey
						</Button>
					)}
				</form>

				<EmailLinkSignIn />

				<div className="space-y-1 text-center text-xs text-muted-foreground">
					<p>
						Don't have an account?{' '}
						<Link
							to="/signup"
							search={{ redirect }}
							className="text-primary hover:text-primary-hover"
						>
							Sign up
						</Link>
					</p>
					{redirect && <p>Ask your admin for an invite</p>}
				</div>
			</div>
		</div>
	)
}
