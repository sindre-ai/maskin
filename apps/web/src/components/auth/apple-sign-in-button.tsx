import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'
import { useEffect, useState } from 'react'

/**
 * Continue with Apple, for the sign-up and login pages. The server decides whether it is on (the
 * apple-sign-in flag plus the Services ID and key in settings) and this asks once: while the
 * answer is no, or has not arrived, nothing is drawn and the page looks as it always has.
 *
 * Starting the flow is a full navigation, because Apple's page and the API's cookie need the
 * browser, not a fetch. Like the other provider buttons it draws an "or" line under itself.
 */
export function AppleSignInButton({
	redirect,
	className,
}: { redirect?: string; className?: string }) {
	const [enabled, setEnabled] = useState(false)

	useEffect(() => {
		let cancelled = false
		api.auth
			.appleConfig()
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
		window.location.assign(`/api/auth/apple/start${query}`)
	}

	// Apple's button is black with a white mark, or white with a black mark on a dark page.
	const look =
		'w-full border-transparent bg-black text-white hover:bg-black/85 hover:text-white dark:bg-white dark:text-black dark:hover:bg-white/85 dark:hover:text-black'
	return (
		<>
			<Button
				type="button"
				variant="outline"
				onClick={start}
				className={className ? `${className} ${look}` : look}
			>
				<AppleMark />
				Continue with Apple
			</Button>
			<div className="or-divider flex items-center gap-3 text-xs text-muted-foreground">
				<span className="h-px flex-1 bg-border" />
				or
				<span className="h-px flex-1 bg-border" />
			</div>
		</>
	)
}

// Apple's own mark: it is a brand asset, not a theme token, and takes the button's text colour.
function AppleMark() {
	return (
		<svg viewBox="0 0 24 24" aria-hidden="true" className="size-4" fill="currentColor">
			<path d="M16.37 1.43c0 1.14-.46 2.2-1.2 2.98-.8.84-2.1 1.5-3.16 1.41-.13-1.1.4-2.24 1.15-3 .82-.85 2.2-1.46 3.21-1.39ZM20.9 17.1c-.55 1.27-.81 1.84-1.52 2.96-.99 1.57-2.38 3.52-4.1 3.54-1.53.02-1.93-1-4.01-.99-2.08.01-2.52 1.01-4.05.99-1.72-.02-3.04-1.78-4.03-3.35C-.6 15.9-.9 10.8 1.74 8.1 3.1 6.7 5 5.9 6.8 5.9c1.84 0 3 1 4.52 1 1.48 0 2.38-1 4.5-1 1.6 0 3.3.87 4.5 2.38-3.95 2.16-3.31 7.8.58 8.82Z" />
		</svg>
	)
}
