import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { api } from '@/lib/api'
import { cn } from '@/lib/cn'
import { PILL_BUTTON } from '@/lib/pill-button'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/forgot-password')({
	head: () => ({ meta: [{ title: 'Reset your password — Maskin' }] }),
	component: ForgotPasswordPage,
})

// The same message follows every submit that reaches the server, so the page never shows whether
// an email has an account.
function ForgotPasswordPage() {
	const { t } = useTranslation('leftovers')
	const [email, setEmail] = useState('')
	const [error, setError] = useState('')
	const [loading, setLoading] = useState(false)
	const [sent, setSent] = useState(false)

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault()
		if (!email.trim()) {
			setError(t('entry.forgot.emailRequired'))
			return
		}
		setLoading(true)
		try {
			await api.auth.forgotPassword(email.trim())
			setSent(true)
		} catch {
			setError(t('entry.forgot.error'))
		} finally {
			setLoading(false)
		}
	}

	return (
		<div className="flex min-h-screen items-center justify-center px-4">
			<div className="w-full max-w-sm space-y-6">
				<div className="text-center">
					<h1 className="text-[26px] font-bold tracking-tight">{t('entry.forgot.title')}</h1>
					<p className="mt-1 text-sm text-muted-foreground">{t('entry.forgot.intro')}</p>
				</div>

				{sent ? (
					<output className="block text-center text-sm">{t('entry.forgot.sent')}</output>
				) : (
					<form onSubmit={handleSubmit} className="space-y-4">
						<div>
							<Label className="mb-1 text-[13px] font-semibold text-foreground">
								{t('entry.forgot.email')}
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

						{error && <p className="text-xs text-error">{error}</p>}

						<Button type="submit" disabled={loading} className={cn(PILL_BUTTON, 'w-full')}>
							{loading ? t('entry.forgot.sending') : t('entry.forgot.send')}
						</Button>
					</form>
				)}

				<p className="text-center text-xs text-muted-foreground">
					<Link to="/login" className="text-primary hover:text-primary-hover">
						{t('entry.forgot.back')}
					</Link>
				</p>
			</div>
		</div>
	)
}
