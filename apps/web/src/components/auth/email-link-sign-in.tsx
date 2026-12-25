import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useAuthMethods } from '@/hooks/use-auth-methods'
import { api } from '@/lib/api'
import { cn } from '@/lib/cn'
import { PILL_BUTTON } from '@/lib/pill-button'
import { useState } from 'react'

/**
 * "Email me a link" for the login and sign-up pages. This is the one place the email-link-signin
 * flag is read on the web (through the server's methods answer): off, it renders nothing and the
 * page is as it was. The same message follows every send, so it never shows whether an address has
 * an account.
 */
export function EmailLinkSignIn() {
	const { link } = useAuthMethods()
	const [email, setEmail] = useState('')
	const [error, setError] = useState('')
	const [loading, setLoading] = useState(false)
	const [sent, setSent] = useState(false)

	if (!link) return null

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		if (!email.trim()) {
			setError('Email is required')
			return
		}
		setLoading(true)
		try {
			await api.auth.requestSignInLink(email.trim())
			setSent(true)
		} catch {
			setError('Something went wrong. Try again in a few minutes.')
		} finally {
			setLoading(false)
		}
	}

	return (
		<div className="space-y-3 border-t border-border pt-4">
			<p className="text-center text-xs text-muted-foreground">Or skip the password</p>
			{sent ? (
				<p className="text-center text-sm text-muted-foreground">
					If that address can get email, a link is on its way. It works once and expires in 15
					minutes.
				</p>
			) : (
				<form onSubmit={handleSubmit} className="space-y-3">
					<div>
						<Label htmlFor="link-email" className="mb-1 text-[13px] font-semibold text-foreground">
							Email
						</Label>
						<Input
							id="link-email"
							type="email"
							autoComplete="email"
							value={email}
							onChange={(e) => {
								setEmail(e.target.value)
								setError('')
							}}
							placeholder="you@example.com"
						/>
					</div>
					{error && <p className="text-xs text-error">{error}</p>}
					<Button
						type="submit"
						variant="outline"
						disabled={loading}
						className={cn(PILL_BUTTON, 'w-full')}
					>
						{loading ? 'Sending...' : 'Email me a link'}
					</Button>
				</form>
			)}
		</div>
	)
}
