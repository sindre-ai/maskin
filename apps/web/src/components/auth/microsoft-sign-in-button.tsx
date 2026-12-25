import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'
import { useEffect, useState } from 'react'

/**
 * Continue with Microsoft, for the sign-up and login pages. Same shape as the Google button: the
 * server decides whether it is on (the microsoft-sign-in flag plus the Microsoft app registration
 * in settings) and this asks once. While the answer is no, or has not arrived, nothing is drawn.
 *
 * Starting the flow is a full navigation, because Microsoft's page and the API's cookie need the
 * browser, not a fetch.
 */
export function MicrosoftSignInButton({
	redirect,
	className,
}: { redirect?: string; className?: string }) {
	const [enabled, setEnabled] = useState(false)

	useEffect(() => {
		let cancelled = false
		api.auth
			.microsoftConfig()
			.then((config) => {
				if (!cancelled) setEnabled(config.enabled === true)
			})
			.catch(() => {
				// A failed answer reads as off: the password form is all there is.
			})
		return () => {
			cancelled = true
		}
	}, [])

	if (!enabled) return null

	const start = () => {
		const query = redirect ? `?redirect=${encodeURIComponent(redirect)}` : ''
		window.location.assign(`/api/auth/microsoft/start${query}`)
	}

	return (
		<>
			<Button
				type="button"
				variant="outline"
				onClick={start}
				className={className ? `${className} w-full` : 'w-full'}
			>
				<MicrosoftMark />
				Continue with Microsoft
			</Button>
			<div className="or-divider flex items-center gap-3 text-xs text-muted-foreground">
				<span className="h-px flex-1 bg-border" />
				or
				<span className="h-px flex-1 bg-border" />
			</div>
		</>
	)
}

// Microsoft's own four-square mark: brand colours are not theme tokens, they are Microsoft's.
function MicrosoftMark() {
	return (
		<svg viewBox="0 0 23 23" aria-hidden="true" className="size-4">
			<path fill="#F25022" d="M1 1h10v10H1z" />
			<path fill="#7FBA00" d="M12 1h10v10H12z" />
			<path fill="#00A4EF" d="M1 12h10v10H1z" />
			<path fill="#FFB900" d="M12 12h10v10H12z" />
		</svg>
	)
}
