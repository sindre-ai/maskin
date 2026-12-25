import { Button } from '@/components/ui/button'
import { cn } from '@/lib/cn'
import { pushFaroError } from '@/lib/faro'
import { captureException } from '@/lib/sentry'
import { isChunkLoadError, reloadForChunkLoadError } from '@/lib/stale-build-reload'
import { useRouter } from '@tanstack/react-router'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

// Compact variant is used inline in retry flows (see `QueryStateError`) — an
// error that a refetch resolves inside this window is never reported.
export const COMPACT_CAPTURE_DELAY_MS = 3000

// React catches render errors before they reach window.onerror, so Faro's
// ErrorsInstrumentation never sees them — an error boundary is the only place
// this class of error can be reported from. Both SDKs are notified here for
// the same reason they both run in main.tsx: the Faro-vs-Sentry comparison is
// only meaningful if they see the same errors. See lib/faro.ts.
export function reportRouteError(error: Error): void {
	captureException(error)
	pushFaroError(error)
}

export function RouteError({
	error,
	compact,
	title,
	message,
	onRetry,
	reset,
	className,
}: {
	error: Error
	/** Inline variant for panels — no min-h, no vertical centering, tighter spacing. */
	compact?: boolean
	title?: string
	/** Plain words shown to the person. The raw `error.message` sits behind a Details fold. */
	message?: string
	/** Override the default retry (e.g. `query.refetch`). */
	onRetry?: () => void
	/** The route error boundary's `reset`. Without it the boundary keeps showing the error after a retry. */
	reset?: () => void
	className?: string
}) {
	const { t } = useTranslation('leftovers')
	const router = useRouter()
	const capturedRef = useRef<Error | null>(null)

	useEffect(() => {
		if (capturedRef.current === error) return

		// A page file missing after a deploy is fixed by loading the new release, so reload (once a
		// minute at most) before reporting. If the guard says no, it falls through to the normal screen.
		if (reloadForChunkLoadError(error)) return

		if (compact) {
			const timer = window.setTimeout(() => {
				reportRouteError(error)
				capturedRef.current = error
			}, COMPACT_CAPTURE_DELAY_MS)
			return () => window.clearTimeout(timer)
		}

		reportRouteError(error)
		capturedRef.current = error
	}, [error, compact])

	const handleRetry = () => {
		// Invalidating the router cannot fetch a file the server no longer has; only a reload can.
		if (isChunkLoadError(error)) {
			window.location.reload()
			return
		}
		if (onRetry) {
			onRetry()
			return
		}
		// A render error leaves the router's own state untouched, so refetch the cached queries
		// as well, then clear the boundary so the page renders again.
		router.invalidate()
		router.options.context?.queryClient?.invalidateQueries()
		reset?.()
	}

	// The raw code error stays reachable for support and bug reports, but not in the first line.
	const shownTitle = title ?? t('shared.routeError.title')
	const shownMessage = message ?? t('shared.routeError.message')
	const details = error.message ? (
		<details className="text-xs text-muted-foreground">
			<summary className="cursor-pointer select-none">{t('shared.routeError.details')}</summary>
			<p className="mt-1 break-words">{error.message}</p>
		</details>
	) : null

	if (compact) {
		return (
			<div className={cn('py-8 text-center', className)}>
				<p className="text-sm font-medium text-foreground">{shownTitle}</p>
				<p className="mt-1 text-xs text-muted-foreground">{shownMessage}</p>
				{details && <div className="mt-2">{details}</div>}
				<Button variant="outline" size="sm" onClick={handleRetry} className="mt-3">
					{t('shared.action.tryAgain')}
				</Button>
			</div>
		)
	}

	return (
		<div className={cn('flex min-h-[50vh] items-center justify-center', className)}>
			<div className="text-center space-y-4 max-w-md">
				<h2 className="text-lg font-semibold text-foreground">{shownTitle}</h2>
				<p className="text-sm text-muted-foreground">{shownMessage}</p>
				{details}
				<Button onClick={handleRetry}>{t('shared.action.tryAgain')}</Button>
			</div>
		</div>
	)
}
