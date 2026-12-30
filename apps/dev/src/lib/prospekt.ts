import { configureProspekt } from '@prospekt/api'
import { capturePosthogEvent } from './analytics/posthog'
import { evictBillingUsage } from './billing-usage-cache'
import { normalizeToUsdMinor } from './credit-billing'
import { validationFailureHook } from './errors'
import { recordEvent } from './events/record-event'
import { createWindowLimiter } from './fixed-window-limiter'
import { creditBalanceCents } from './llm-routing'
import { errorSchema, workspaceIdHeader } from './openapi-schemas'
import { assertWorkspaceWriterRole } from './workspace-auth'

// The one seam between this app and the Prospekt module (modules/prospekt, not open source). The
// module never imports the app: everything it needs is handed over here, once, on first import.
configureProspekt({
	normalizeToUsdMinor,
	creditBalanceCents,
	evictBillingUsage,
	recordEvent,
	captureEvent: capturePosthogEvent,
	validationFailureHook,
	errorSchema,
	workspaceIdHeader,
	createWindowLimiter,
	assertWorkspaceWriterRole,
})

export {
	createFirmLookupRoutes,
	mountOutsiderSignin,
	outsiderSigninAvailable,
	readProspectingUsage,
} from '@prospekt/api'
