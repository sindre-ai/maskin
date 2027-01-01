import { MutationCache, QueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ApiError } from './api'
import { errorSentence } from './error-sentence'
import i18n from './i18n'
import { isViewerRefusal, viewerReadOnlyMessage } from './workspace-role'

export const queryClient = new QueryClient({
	mutationCache: new MutationCache({
		onError: (error, _variables, _context, mutation) => {
			// A mutation that sets `meta: { handlesOwnErrors: true }` shows its own
			// message; a second generic toast here would stack on top of it.
			if (mutation.meta?.handlesOwnErrors) return
			// A viewer's write the server refused (the control was not disabled, or the
			// role changed after the page loaded). One plain message, and a fixed id so
			// a burst of refused saves shows it once.
			if (isViewerRefusal(error)) {
				toast.error(viewerReadOnlyMessage(), { id: 'viewer-read-only' })
				return
			}
			if (error instanceof ApiError && error.hasFieldErrors()) return
			// PLAN_CAP_EXCEEDED is always rendered by the call site via
			// `toastSessionCreateError`, which shows an actionable "upgrade / buy
			// credits" toast with a Go to Billing action. Without this bail-out the
			// generic handler stacked a second toast carrying the raw backend string
			// next to it. Same reasoning as the field-error case above: if a call
			// site owns the presentation, the global fallback must stay quiet.
			if (
				error instanceof ApiError &&
				(error.code === 'PLAN_CAP_EXCEEDED' || error.code === 'TRIAL_NOT_STARTED')
			)
				return
			const fallback = i18n.t('leftovers:mergechat.somethingWentWrong')
			toast.error(error instanceof ApiError ? errorSentence(error, fallback) : fallback)
		},
	}),
	defaultOptions: {
		queries: {
			staleTime: 30_000,
			retry: (failureCount, error) => {
				if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
					return false
				}
				return failureCount < 3
			},
			retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 30_000),
			refetchOnWindowFocus: false,
		},
	},
})
