import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'
import { useEffect, useState } from 'react'

/**
 * Continue with Google, for the sign-up and login pages. The server decides whether it is on (the
 * google-sign-in flag plus the Google web client in settings) and this asks once: while the answer
 * is no, or has not arrived, nothing is drawn and the page looks as it always has.
 *
 * Starting the flow is a full navigation, because Google's page and the API's cookie need the
 * browser, not a fetch.
 */
export function GoogleSignInButton({
	redirect,
	className,
}: { redirect?: string; className?: string }) {
	const [enabled, setEnabled] = useState(false)

	useEffect(() => {
		let cancelled = false
		api.auth
			.googleConfig()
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
		window.location.assign(`/api/auth/google/start${query}`)
	}

	return (
		<>
			<Button
				type="button"
				variant="outline"
				onClick={start}
				className={className ? `${className} w-full` : 'w-full'}
			>
				<GoogleMark />
				Continue with Google
			</Button>
			<div className="or-divider flex items-center gap-3 text-xs text-muted-foreground">
				<span className="h-px flex-1 bg-border" />
				or
				<span className="h-px flex-1 bg-border" />
			</div>
		</>
	)
}

// Google's own four-colour mark: brand colours are not theme tokens, they are Google's.
function GoogleMark() {
	return (
		<svg viewBox="0 0 24 24" aria-hidden="true" className="size-4">
			<path
				fill="#4285F4"
				d="M23.5 12.27c0-.85-.08-1.67-.22-2.45H12v4.64h6.46a5.52 5.52 0 0 1-2.4 3.62v3h3.88c2.27-2.09 3.56-5.17 3.56-8.81Z"
			/>
			<path
				fill="#34A853"
				d="M12 24c3.24 0 5.96-1.07 7.94-2.92l-3.88-3a7.2 7.2 0 0 1-10.7-3.78H1.34v3.09A12 12 0 0 0 12 24Z"
			/>
			<path
				fill="#FBBC05"
				d="M5.36 14.3a7.2 7.2 0 0 1 0-4.6V6.61H1.34a12 12 0 0 0 0 10.78l4.02-3.09Z"
			/>
			<path
				fill="#EA4335"
				d="M12 4.77c1.76 0 3.34.6 4.59 1.8l3.44-3.44A11.5 11.5 0 0 0 12 0 12 12 0 0 0 1.34 6.61L5.36 9.7A7.2 7.2 0 0 1 12 4.77Z"
			/>
		</svg>
	)
}
