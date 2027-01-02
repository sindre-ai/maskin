import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { serveStatic } from '@hono/node-server/serve-static'
import { type NodeWebSocket, createNodeWebSocket } from '@hono/node-ws'
import { OpenAPIHono } from '@hono/zod-openapi'
import { authMiddleware } from '@maskin/auth'
import type { Database } from '@maskin/db'
import { getAllModules } from '@maskin/module-sdk'
import type { PgNotifyBridge } from '@maskin/realtime'
import type { StorageProvider } from '@maskin/storage'
import type { MiddlewareHandler } from 'hono'
import { cors } from 'hono/cors'
import { logger as honoLogger } from 'hono/logger'
import { CLIENT_SOURCE_HEADER } from './lib/analytics/knowledge-events'
import { buildAppleAppSiteAssociation } from './lib/apple-app-site-association'
import { chatWriteLog } from './lib/chat-write-log'
import { ApiErrorCode, createApiError, mapStatusToCode, validationFailureHook } from './lib/errors'
import { createHealthHandler } from './lib/health'
import { PlanCapExceededError, TrialNotStartedError } from './lib/llm-routing'
import { logger } from './lib/logger'
import { stopGuard } from './lib/mandates/stop-guard'
import { commitSha, createReadyHandler } from './lib/readiness'
import { redactLogLine } from './lib/redact-path'
import { requestTiming } from './lib/request-timing'
import { requestVia } from './lib/request-via'
import { Sentry, resolveClientSourceTag } from './lib/sentry'
import {
	FlowCapExceededError,
	OwnershipCapExceededError,
	SeatCapExceededError,
	flowCapErrorBody,
	ownershipCapErrorBody,
	seatCapErrorBody,
} from './lib/workspace-capacity'
import { dbLoadShed, isExempt as isLoadSheddingExempt } from './middleware/db-load-shed'
import { createIdempotencyMiddleware } from './middleware/idempotency'
import { inFlightCap } from './middleware/in-flight-cap'
import { listReadCache } from './middleware/list-read-cache'
import { supportChatScope } from './middleware/support-chat-scope'
import { workspaceScope } from './middleware/workspace-scope'
import accessStopsRoutes from './routes/access-stops'
import accountRoutes from './routes/account'
import actorAvatarRoutes from './routes/actor-avatar'
import actorCheckerRoleRoutes from './routes/actor-checker-role'
import actorWorkRoleRoutes from './routes/actor-work-role'
import actorsRoutes from './routes/actors'
import adminLandingFunnelRoutes from './routes/admin-landing-funnel'
import adminLinkedinUnipileRoutes from './routes/admin-linkedin-unipile'
import agentServerReconcileRoutes from './routes/agent-server-reconcile'
import agentSkillAttachmentsRoutes from './routes/agent-skill-attachments'
import agentSkillsRoutes from './routes/agent-skills'
import agentUseCasesRoutes from './routes/agent-use-cases'
import apiKeysRoutes from './routes/api-keys'
import authRoutes from './routes/auth'
import billingRoutes from './routes/billing'
import briefingRoutes from './routes/briefing'
import claudeOauthRoutes from './routes/claude-oauth'
import conversationsRoutes from './routes/conversations'
// import desktopTeachRoutes from './routes/desktop-teach'
import customMcpServersRoutes from './routes/custom-mcp-servers'
import dataQueryRoutes from './routes/data-query'
import desktopRoutes from './routes/desktop'
import deviceAuthRoutes from './routes/device-auth'
import devicesRoutes from './routes/devices'
import dineroReviewRoutes from './routes/dinero-review'
import emailDigestFeedbackRoutes from './routes/email-digest-feedback'
import emailPickRoutes from './routes/email-pick'
import emailStopRoutes from './routes/email-stop'
import eventsRoutes from './routes/events'
import extensionsRoutes from './routes/extensions'
import featureFlagsRoutes from './routes/feature-flags'
import fileCommentsRoutes from './routes/file-comments'
import fileProposalsRoutes from './routes/file-proposals'
import fileSignRoutes from './routes/file-sign'
import filesRoutes from './routes/files'
import forYouRoutes from './routes/for-you'
import gateRecordsRoutes from './routes/gate-records'
import githubLinkLookupRoutes from './routes/github-link-lookup'
import githubProxyRoutes from './routes/github-proxy'
import graphRoutes from './routes/graph'
import guardrailsRoutes from './routes/guardrails'
import heldSendsRoutes, { objectHeldSendsRoutes } from './routes/held-sends'
import historyExportRoutes from './routes/history-export'
import importsRoutes from './routes/imports'
import installedLoopsRoutes from './routes/installed-loops'
import integrationsRoutes, { webhookApp } from './routes/integrations'
import integrationsDeepdotsRoutes from './routes/integrations-deepdots'
import integrationsDeepdotsMcpRoutes from './routes/integrations-deepdots-mcp'
import integrationsGatewayRoutes from './routes/integrations-gateway'
import integrationsGmailRoutes from './routes/integrations-gmail'
import integrationsGoogleCalendarRoutes from './routes/integrations-google-calendar'
import integrationsGoogleDisconnectRoutes from './routes/integrations-google-disconnect'
import integrationsGoogleDriveRoutes from './routes/integrations-google-drive'
import integrationsGoogleDriveMcpRoutes from './routes/integrations-google-drive-mcp'
import integrationsGoogleMeetMcpRoutes from './routes/integrations-google-meet-mcp'
import integrationsGoogleSearchConsoleMcpRoutes from './routes/integrations-google-search-console-mcp'
import integrationsGrantsRoutes from './routes/integrations-grants'
import integrationsICloudRoutes from './routes/integrations-icloud'
import integrationsICloudMcpRoutes from './routes/integrations-icloud-mcp'
import integrationsKeychainRoutes from './routes/integrations-keychain'
import integrationsLinkedinRoutes from './routes/integrations-linkedin-unipile'
import integrationsLinkedinMcpRoutes from './routes/integrations-linkedin-unipile-mcp'
import integrationsMicrosoftMcpRoutes from './routes/integrations-microsoft-mcp'
import integrationsOAuthAppRoutes from './routes/integrations-oauth-app'
import integrationsReadmeRoutes from './routes/integrations-readme'
import integrationsResendRoutes from './routes/integrations-resend'
import integrationsSkjaldConnectRoutes from './routes/integrations-skjald-connect'
import integrationsSlackMcpRoutes from './routes/integrations-slack-mcp'
import integrationsWordpressSelfHostedRoutes from './routes/integrations-wordpress-self-hosted'
import integrationsWordpressSelfHostedMcpRoutes from './routes/integrations-wordpress-self-hosted-mcp'
import integrationsYoutubeMcpRoutes from './routes/integrations-youtube-mcp'
import keychainAdminRoutes from './routes/keychain-admin'
import linkPreviewImageRoutes from './routes/link-preview-images'
import liveActivitiesRoutes from './routes/live-activities'
import loopsRoutes from './routes/loops'
import { mailEventsWebhookApp } from './routes/mail-events'
import mandatesRoutes from './routes/mandates'
import marketplaceLoopsRoutes from './routes/marketplace-loops'
import mcpRoutes from './routes/mcp'
import mcpGuardRoutes from './routes/mcp-guard'
import methodRoutes from './routes/method'
import miniAppRegenRoutes from './routes/mini-app-regen'
import notificationPreferencesRoutes from './routes/notification-preferences'
import notificationsRoutes from './routes/notifications'
import oauthRoutes from './routes/oauth'
import oauthClientMetadataRoutes from './routes/oauth-client-metadata'
import oauthDiscoveryRoutes from './routes/oauth-discovery'
import oauthTokenRoutes from './routes/oauth-token'
import objectApprovalsRoutes from './routes/object-approvals'
import objectCheckResultsRoutes from './routes/object-check-results'
import objectDoneWhenRoutes from './routes/object-done-when'
import objectGoAheadRoutes from './routes/object-go-ahead'
import objectNextStepRoutes from './routes/object-next-step'
import objectOutcomeRoutes from './routes/object-outcome'
import objectsRoutes from './routes/objects'
import openaiAppsChallengeRoutes from './routes/openai-apps-challenge'
import pendingItemChangesRoutes from './routes/pending-item-changes'
import pilotGateRoutes from './routes/pilot-gate'
import publicBetStrategistRoutes from './routes/public-bet-strategist'
import publicLandingEventsRoutes from './routes/public-landing-events'
import receiptIntakeRoutes, { receiptUploadApp, receiptWebhookApp } from './routes/receipt-intake'
import rehearsalRoutes from './routes/rehearsal'
import relationshipsRoutes from './routes/relationships'
import savedViewsRoutes from './routes/saved-views'
import searchRoutes from './routes/search'
import sessionsRoutes from './routes/sessions'
import stripeWebhookRoutes from './routes/stripe-webhook'
import subscriptionsRoutes from './routes/subscriptions'
import telemetryRoutes from './routes/telemetry'
import telemetryClientRoutes from './routes/telemetry-client'
import testGrantsRoutes, { isTestGrantEnabled } from './routes/test-grants'
import transcriptionsRoutes from './routes/transcriptions'
import trashRoutes from './routes/trash'
import triggersRoutes from './routes/triggers'
import userDisplaySettingsRoutes from './routes/user-display-settings'
import voiceSessionsRoutes from './routes/voice-sessions'
import webPushRoutes from './routes/web-push'
import workRoutes from './routes/work'
import workReportRoutes from './routes/work-report'
import workspaceInvitationsRoutes from './routes/workspace-invitations'
import workspaceSkillsRoutes from './routes/workspace-skills'
import workspacesRoutes from './routes/workspaces'
import youtubeActionsRoutes from './routes/youtube-actions'
import type { AgentStorageManager } from './services/agent-storage'
import type { SessionManager } from './services/session-manager'
import { supportChatSide } from './services/support-relay'

export type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		notifyBridge: PgNotifyBridge
		sessionManager: SessionManager
		agentStorage: AgentStorageManager
		storageProvider: StorageProvider
		/** The session a session key was minted for; null for any other key. Set by auth. */
		apiKeySessionId?: string | null
		/**
		 * The originating session's id, when the request carried a well-formed
		 * `X-Maskin-Session-Id` header (S2 writer hook). Undefined for human
		 * writes direct from the UI and for any request whose header was
		 * missing / not a uuid. Route handlers pass this to `recordEvent` via
		 * `provenance: { sessionId, entityKind }` on object/file mutations to
		 * trigger the `produced_by` edge write.
		 */
		maskinSessionId?: string
	}
}

/**
 * Per client (a hash of its credential), reads that run at once, reads allowed to wait, and how
 * long they wait. The pool is 20 (DB_POOL_SIZE) and auth alone takes a connection per request, so
 * 8 leaves room for others; a page that fires more than 8 reads at once just queues the rest for
 * a moment.
 */
const CLIENT_MAX_IN_FLIGHT = 8
const CLIENT_MAX_WAITING = 60
const CLIENT_MAX_WAIT_MS = 10_000

export interface AppDeps {
	db: Database
	notifyBridge: PgNotifyBridge
	sessionManager: SessionManager
	agentStorage: AgentStorageManager
	storageProvider: StorageProvider
	/** True while the database is backed up; turns on refusing reads. Omitted, nothing is refused. */
	dbBackedUp?: () => boolean
	/**
	 * A connection that logs in as the runtime role (no owner rights, no BYPASSRLS). When set,
	 * each workspace request runs on it in one transaction with the workspace set, so the
	 * workspace policies on the core tables apply. Omitted, every request uses `db` as before.
	 */
	runtimeDb?: Database
}

export interface CreateAppOptions {
	/** Port advertised in the OpenAPI `servers` URL. Defaults to PORT env or 3000. */
	port?: number
	/** Comma-separated CORS origins. Defaults to CORS_ORIGIN env or ['http://localhost:5173']. */
	corsOrigins?: string[]
	/** Directory to serve as static files (SPA). Defaults to STATIC_DIR env or ../../web/dist. */
	staticDir?: string
	/**
	 * Mount routes from `@maskin/module-sdk` registered modules. Defaults to true.
	 * Set to false for spec-export paths — third-party extension routes aren't
	 * part of the core OpenAPI contract, and booting them costs time and risks
	 * side effects for no benefit when we just want the spec.
	 */
	includeExtensions?: boolean
	/**
	 * Receives the Node WebSocket handle created for this app. The server boot
	 * (index.ts) calls `injectWebSocket(server)` on it once `serve()` returns —
	 * upgrade requests are only routed to the app after that. Optional so tests
	 * and spec-export paths, which never open a socket, can ignore it.
	 */
	onNodeWebSocket?: (nodeWebSocket: NodeWebSocket) => void
}

const STATIC_FILE_PATH_RE =
	/^\/(assets|fonts)\/|\.(js|mjs|css|map|json|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|txt|xml|webmanifest)$/i

const INDEX_HTML_CACHE_CONTROL = 'no-cache'

/** Sets Cache-Control on a 200 that has none. A 404 for a missing file stays no-store. */
function cacheWhenFound(value: string): MiddlewareHandler {
	return async (c, next) => {
		await next()
		if (c.res.status === 200 && !c.res.headers.has('Cache-Control')) {
			c.header('Cache-Control', value)
		}
	}
}

const OPENAPI_INFO = {
	title: 'Maskin Dev Workspace API',
	version: '0.1.0',
	description: 'Unified API for insights, bets, tasks, actors, and automation',
}

export function getOpenApiConfig(port = 3000) {
	return {
		openapi: '3.1.0' as const,
		info: OPENAPI_INFO,
		servers: [{ url: `http://localhost:${port}` }],
	}
}

export function createApp(deps: AppDeps, options: CreateAppOptions = {}): OpenAPIHono<Env> {
	const { db, notifyBridge, sessionManager, agentStorage, storageProvider } = deps
	const port = options.port ?? (Number(process.env.PORT) || 3000)
	const allowedOrigins =
		options.corsOrigins ??
		(process.env.CORS_ORIGIN
			? process.env.CORS_ORIGIN.split(',').map((o) => o.trim())
			: ['http://localhost:5173'])

	const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })
	const nodeWebSocket = createNodeWebSocket({ app })
	options.onNodeWebSocket?.(nodeWebSocket)

	app.onError((err, c) => {
		if (err instanceof TrialNotStartedError) {
			logger.warn('Trial not started', { plan: err.plan })
			return c.json(
				{ error: { code: ApiErrorCode.TRIAL_NOT_STARTED, message: err.message, plan: err.plan } },
				402,
			)
		}
		if (err instanceof PlanCapExceededError) {
			logger.warn('Plan cap exceeded', {
				plan: err.plan,
				used: err.used,
				cap: err.cap,
				periodEnd: err.periodEnd,
			})
			return c.json(
				{
					error: {
						code: ApiErrorCode.PLAN_CAP_EXCEEDED,
						message: err.message,
						plan: err.plan,
						used: err.used,
						cap: err.cap,
						period_end: err.periodEnd,
					},
				},
				402,
			)
		}
		if (err instanceof SeatCapExceededError) {
			logger.warn('Workspace seat cap exceeded', {
				workspaceId: err.workspaceId,
				plan: err.plan,
				used: err.used,
				cap: err.cap,
			})
			return c.json(seatCapErrorBody(err), 403)
		}
		if (err instanceof FlowCapExceededError) {
			logger.warn('Workspace flow cap exceeded', {
				workspaceId: err.workspaceId,
				plan: err.plan,
				used: err.used,
				cap: err.cap,
			})
			return c.json(flowCapErrorBody(err), 403)
		}
		if (err instanceof OwnershipCapExceededError) {
			logger.warn('Workspace ownership cap exceeded', {
				actorId: err.actorId,
				effectiveTier: err.effectiveTier,
				used: err.used,
				cap: err.cap,
			})
			return c.json(ownershipCapErrorBody(err), 403)
		}
		if ('status' in err && typeof err.status === 'number') {
			return c.json(createApiError(mapStatusToCode(err.status), err.message), err.status as 400)
		}
		const cause = (err as { cause?: unknown }).cause as
			| {
					message?: string
					code?: string
					detail?: string
					hint?: string
					position?: string
					where?: string
					schema_name?: string
					table_name?: string
					column_name?: string
			  }
			| undefined
		// Non-Postgres errors (S3 ECONNREFUSED, fetch failures, AggregateError,
		// etc.) don't populate the pg* fields on `cause`, so a raw `Unhandled
		// error` line with only pgCode=undefined tells the on-call nothing. Pull
		// the error's own name + optional `code` off the top-level err so
		// e.g. an S3 ECONNREFUSED shows up as `errName: AggregateError,
		// errCode: ECONNREFUSED` in the webServer stdout Playwright captures.
		const errName = (err as { name?: string }).name
		const errCode = (err as { code?: string }).code
		// Guarded — this is the last line of defense before a response goes out.
		// A throwing Sentry call must never suppress the actual error response
		// or the diagnostic log line below.
		try {
			Sentry.captureException(err, {
				tags: { path: c.req.path, method: c.req.method },
				extra: { pgCode: cause?.code, pgTable: cause?.table_name, errCode, errName },
			})
		} catch (sentryErr) {
			console.error('[sentry] captureException failed', sentryErr)
		}
		logger.error(
			'Unhandled error',
			{
				error: String(err),
				errName,
				errCode,
				cause: cause?.message ?? (cause ? String(cause) : undefined),
				pgCode: cause?.code,
				pgDetail: cause?.detail,
				pgHint: cause?.hint,
				pgPosition: cause?.position,
				pgWhere: cause?.where,
				pgSchema: cause?.schema_name,
				pgTable: cause?.table_name,
				pgColumn: cause?.column_name,
				stack: err.stack,
			},
			{ skipSentry: true },
		)
		return c.json(createApiError(ApiErrorCode.INTERNAL_ERROR, 'An unexpected error occurred'), 500)
	})

	// /mcp uses a wildcard origin without credentials because chat-client
	// webviews vary by origin. Do NOT add `credentials: true` to the /mcp
	// policy — browsers reject wildcard + credentials together. /api/* uses
	// the configured-origin policy with credentials for the web app.
	// Every answer says which commit this copy runs, so the deploy probe can tell the old copy
	// from the new one. First in line, so refused and shed answers carry it too.
	const commit = commitSha()
	app.use('*', async (c, next) => {
		await next()
		try {
			c.res.headers.set('X-Maskin-Commit', commit)
		} catch {
			// A response whose headers are read-only (one passed through from fetch): copy it.
			c.res = new Response(c.res.body, c.res)
			c.res.headers.set('X-Maskin-Commit', commit)
		}
	})

	app.use('/mcp', cors({ origin: '*', exposeHeaders: ['WWW-Authenticate'] }))
	// The web app can call the API from a second host that skips the Cloudflare Worker
	// (VITE_API_ORIGIN, e.g. https://api.maskin.io). That makes every call cross-origin, so:
	// - maxAge lets the browser reuse one preflight (Authorization makes every call preflighted;
	//   the default of 5s would double the request count).
	// - exposeHeaders lists the only response headers the web client reads besides the
	//   CORS-safelisted ones (Retry-After on 429s, Content-Disposition on skill downloads).
	app.use(
		'/api/*',
		cors({
			origin: allowedOrigins,
			credentials: true,
			maxAge: 7200,
			exposeHeaders: ['Retry-After', 'Content-Disposition'],
		}),
	)
	// Module scripts, stylesheets and fonts loaded from that host are fetched in CORS mode.
	// No credentials: these files are public.
	app.use('/assets/*', cors({ origin: allowedOrigins }))
	app.use('/fonts/*', cors({ origin: allowedOrigins }))
	app.use(
		'*',
		honoLogger((line, ...rest) => console.log(redactLogLine(line.replace(/\?\S*/, '')), ...rest)),
	)

	app.use('/api/*', requestTiming())

	// Ahead of auth, so a refused read does not cost the database lookup auth would have made.
	if (deps.dbBackedUp) {
		let shedSinceLog = 0
		let lastShedLogAt = 0
		app.use(
			'/api/*',
			dbLoadShed(deps.dbBackedUp, () => {
				shedSinceLog += 1
				const now = Date.now()
				if (now - lastShedLogAt < 10_000) return
				logger.warn('Database backed up: refusing reads until it clears', {
					refusedSinceLastLog: shedSinceLog,
				})
				lastShedLogAt = now
				shedSinceLog = 0
			}),
		)
	}

	let capRefusedSinceLog = 0
	let lastCapLogAt = 0
	// One client may not hold the whole database pool. Reads only: a refused write is lost data.
	// Keyed on a hash of the credential, read before auth so a capped request costs no lookup.
	app.use(
		'/api/*',
		inFlightCap({
			max: CLIENT_MAX_IN_FLIGHT,
			maxWaiting: CLIENT_MAX_WAITING,
			maxWaitMs: CLIENT_MAX_WAIT_MS,
			skip: (c) => c.req.method !== 'GET' || isLoadSheddingExempt(c.req.path),
			keyOf: (c) => {
				const credential = c.req.header('Authorization') ?? c.req.header('Cookie')
				if (!credential) return undefined
				return createHash('sha256').update(credential).digest('hex').slice(0, 16)
			},
			onRefuse: () => {
				capRefusedSinceLog += 1
				const now = Date.now()
				if (now - lastCapLogAt < 10_000) return
				logger.warn('Client at its in-flight limit: refusing reads', {
					refusedSinceLastLog: capRefusedSinceLog,
				})
				lastCapLogAt = now
				capRefusedSinceLog = 0
			},
		}),
	)

	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('notifyBridge', notifyBridge)
		c.set('sessionManager', sessionManager)
		c.set('agentStorage', agentStorage)
		c.set('storageProvider', storageProvider)
		await next()
	})

	// Liveness: the process is up and answering. It never touches the database, so a database
	// stall cannot make Docker/Coolify mark the container unhealthy and drop the whole site
	// (a stalled pool is shed by dbLoadShed, and the site keeps answering). The dependency-aware
	// check is /api/health/db (database and file storage), for monitoring.
	app.get('/api/health', (c) => c.json({ status: 'ok', timestamp: new Date().toISOString() }))
	app.get('/api/health/db', createHealthHandler(db, storageProvider))
	// Readiness: true only when this copy can really answer (see lib/readiness.ts). Coolify's
	// rolling update and the deploy probe read it; /api/health stays the liveness check.
	app.get('/api/ready', createReadyHandler(db))

	// Auth allowlist — each exemption has a distinct reason; do not tighten
	// without checking the corresponding flow:
	//   - /api/health, /api/ready, /api/openapi.json: public discovery endpoints
	//   - POST /api/actors: signup bootstrap, mints the first API key
	//   - POST /api/auth/login: pre-auth credential exchange
	//   - POST /api/auth/forgot-password and /reset-password: signed out by nature. Both are rate
	//     limited per IP inside the handler; the emailed one-time token is the credential.
	//   - POST /api/device-auth/start and /token: a keyboard-less device (Apple TV) asking to be
	//     signed in. Both are rate limited per IP inside the handler; the sign-in itself only
	//     completes after a signed-in person approves the code (/preview, /approve, /deny, which
	//     DO go through auth).
	//   - POST /api/devices/unregister: a signed-out phone dropping its own push registration. It has
	//     no API key after sign-out, so the device secret it registered with is the credential
	//     (checked and rate limited per IP inside the handler; routes/devices.ts).
	//   - GET and POST /api/email/stop: the stop link in a summary email. Opened signed out; the
	//     signed token in the URL is the credential, checked in the handler.
	//   - GET and POST /api/email/pick-dismiss: the "Not useful" link under a Marketplace pick.
	//     Same: opened signed out, the signed token is the credential.
	//   - /api/webhooks/*: authenticated via provider HMAC, not our API key
	//   - /api/integrations/{provider}/callback: OAuth redirect can't carry our header
	//   - GET /api/integrations/{provider}/native-launch: same, for native connect
	//   - POST /api/public/landing-events: landing-page funnel event ingest
	//     (per-IP rate-limited inside the handler).
	//   - /api/internal/agent-servers/*: authenticated via the shared bearer
	//     secret enforced inside the handler, not our API key.
	//   - POST /api/internal/mcp-guard/report: the guard wrapper in an agent container
	//     reports a refused tool call with a per-session key checked in the handler.
	//   - POST /api/invites/:token/accept and GET /api/invites/preview: the
	//     invitee is not yet a member of any workspace, so the standard
	//     Bearer + X-Workspace-Id middleware cannot admit them. The accept
	//     handler reads Authorization itself for the authenticated branch;
	//     preview is IP-rate-limited inside the handler. Frontends MUST NOT
	//     send X-Workspace-Id on these calls.
	const auth = authMiddleware(db)
	app.use('/api/*', async (c, next) => {
		const path = c.req.path
		const method = c.req.method
		if (
			path === '/api/health' ||
			path === '/api/health/db' ||
			path === '/api/ready' ||
			path === '/api/openapi.json'
		)
			return next()
		if (path === '/api/actors' && method === 'POST') return next()
		// Profile pictures load through <img>, which cannot send an API key. Image bytes only, and only with the current ?v= (routes/actor-avatar.ts).
		if (method === 'GET' && /^\/api\/actors\/[0-9a-f-]{36}\/avatar$/i.test(path)) return next()
		// Link preview pictures load through <img> too. Picture bytes only, addressed by a random token (routes/link-preview-images.ts).
		if (method === 'GET' && /^\/api\/link-previews\/[0-9a-f-]{36}$/i.test(path)) return next()
		if (path === '/api/auth/login' && method === 'POST') return next()
		if (
			method === 'POST' &&
			(path === '/api/auth/forgot-password' || path === '/api/auth/reset-password')
		) {
			return next()
		}
		if (
			method === 'POST' &&
			(path === '/api/device-auth/start' || path === '/api/device-auth/token')
		) {
			return next()
		}
		if (path === '/api/devices/unregister' && method === 'POST') return next()
		// The stop link in a summary email, opened with nobody signed in. The signed token in the
		// URL is the credential, checked in the handler (routes/email-stop.ts).
		if (path === '/api/email/stop' && (method === 'GET' || method === 'POST')) return next()
		// The "Not useful" link under a Marketplace pick, same: signed token (routes/email-pick.ts).
		if (path === '/api/email/pick-dismiss' && (method === 'GET' || method === 'POST')) return next()
		// The Yes or No under "Was this useful?" in the daily mail, same: signed token (routes/email-digest-feedback.ts).
		if (path === '/api/email/digest-feedback' && (method === 'GET' || method === 'POST'))
			return next()
		if (path.startsWith('/api/webhooks/')) return next()
		// The receipt command route: a receipt key is the only credential, checked in the handler
		// against receipt_intake_keys (routes/receipt-intake.ts). It is not an actor key.
		if (path === '/api/receipt-intake/upload' && method === 'POST') return next()
		if (path.startsWith('/api/internal/agent-servers/')) return next()
		if (path === '/api/internal/mcp-guard/report' && method === 'POST') return next()
		if (path === '/api/public/landing-events' && method === 'POST') return next()
		if (path === '/api/public/bet-strategist/drafts' && method === 'POST') return next()
		if (path === '/api/public/bet-strategist/claim' && method === 'POST') return next()
		if (path === '/api/invites/preview' && method === 'GET') return next()
		if (method === 'POST' && /^\/api\/invites\/[^/]+\/accept$/.test(path)) return next()
		if (/^\/api\/integrations\/[^/]+\/callback$/.test(path)) return next()
		// Native connect: the web-auth browser has no API key either. The sealed, 2-minute
		// ticket is the credential; it sets the state-binding cookie then 302s to the provider.
		if (method === 'GET' && /^\/api\/integrations\/[^/]+\/native-launch$/.test(path)) return next()
		// The Skjald app trades its one-time connect code here. It has no API key, so the code and its PKCE
		// verifier are the credential (routes/integrations-skjald-connect.ts).
		if (path === '/api/integrations/skjald/exchange' && method === 'POST') return next()
		// R11-C · linkedin-unipile fan-out webhook. Unipile POSTs the
		// `account.reconnect` event from outside our network, so it cannot
		// carry a Maskin API key — authenticated by Unipile v2's per-endpoint
		// `unipile-signature` HMAC header, verified inside the handler
		// against `UNIPILE_WEBHOOK_SECRET`.
		if (path === '/api/integrations/linkedin-unipile/webhook' && method === 'POST') return next()
		// The linkedin-unipile MCP endpoints are POST-only and answer every GET with
		// a bare 405 (routes/integrations-linkedin-unipile-mcp.ts). MCP clients
		// probe them with GET to open a server-to-client stream and retry, ~250k
		// times a week, and each one paid two auth round trips to be told no.
		// Same response, answered before auth.
		if (method === 'GET' && /^\/api\/integrations\/linkedin-unipile\/mcp(\/[^/]+)?$/.test(path)) {
			return c.text('Method Not Allowed', 405)
		}

		return auth(c, next)
	})

	// Tag Sentry events with who hit them — actor/workspace UUIDs only, no
	// email or IP (see Sentry's `userInfo` data-collection option, which we
	// deliberately don't enable). Runs after `auth` so actorId is set when
	// present; unauthenticated routes just skip tagging.
	// Guarded like every other Sentry call in this file — this runs on every
	// request, not just the error path, so a throwing Sentry call here must
	// never block the request from reaching its route handler.
	app.use('/api/*', async (c, next) => {
		try {
			const actorId = c.get('actorId')
			if (actorId) Sentry.setUser({ id: actorId })
			const workspaceId = c.req.header('X-Workspace-Id')
			if (workspaceId) Sentry.setTag('workspaceId', workspaceId)
			// Which of our own clients made the call (ui / mcp / agent / …), so an
			// error can be traced to a caller without touching the user-agent —
			// that string carries browser + OS versions and is a fingerprinting
			// vector, whereas this is a closed set of our own component names.
			// Clamped to the allowlist because the header is caller-supplied free
			// text: an unrecognised value must not become an unbounded tag.
			Sentry.setTag('clientSource', resolveClientSourceTag(c.req.header(CLIENT_SOURCE_HEADER)))
			// 'human' | 'agent' — a coarse, non-identifying split that separates
			// autonomous-agent traffic from human traffic when triaging.
			const actorType = c.get('actorType')
			if (actorType) Sentry.setTag('actorType', actorType)
		} catch (sentryErr) {
			console.error('[sentry] setUser/setTag failed', sentryErr)
		}
		await next()
	})

	// One line per file upload and chat message write: actor, client, chat, status. After auth.
	app.use('/api/*', chatWriteLog())

	// S2 writer-hook · attribute a mutation to its originating session by
	// reading the `X-Maskin-Session-Id` header once at the boundary and
	// stashing it on the context. Any route that then calls `recordEvent`
	// with `provenance: { sessionId: c.get('maskinSessionId'), entityKind }`
	// gets a `session → object|file` `produced_by` edge for free. Non-mutating
	// requests are unaffected; requests without the header — human writes
	// direct from the UI — leave the context value undefined and no edge
	// lands, exactly the intended contract.
	app.use('/api/*', async (c, next) => {
		const raw = c.req.header('X-Maskin-Session-Id')?.trim()
		if (raw && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
			c.set('maskinSessionId', raw)
		}
		await next()
	})

	// Which outside tool is writing through MCP, so what it saves can show "via Claude".
	app.use('/api/*', requestVia())

	// A session started from a support chat on our side reads only that chat. Before the read cache
	// so a cached chat list is never served to it.
	app.use(
		'/api/*',
		supportChatScope(db, async (database, { conversationId }) => {
			return (await supportChatSide(database, conversationId)) === 'internal'
		}),
	)

	// A stopped agent's writes are refused here, after auth knows who it is.
	app.use('/api/*', stopGuard(db))

	app.use('/api/*', createIdempotencyMiddleware(db))

	// After auth, so the cache is only read for a proven member. Per-person, a few seconds long.
	app.use('/api/*', listReadCache())

	// After auth: only a workspace auth has checked is set on the transaction. Everything below
	// reads `db` from the context, so it runs on the runtime login when one is configured.
	if (deps.runtimeDb) app.use('/api/*', workspaceScope(deps.runtimeDb))

	app.route('/api/objects', objectApprovalsRoutes)
	app.route('/api/objects', objectCheckResultsRoutes)
	app.route('/api/objects', objectHeldSendsRoutes)
	app.route('/api/held-sends', heldSendsRoutes)
	app.route('/api/pending-item-changes', pendingItemChangesRoutes)
	app.route('/api/objects', objectDoneWhenRoutes)
	app.route('/api/objects', objectOutcomeRoutes)
	app.route('/api/objects', objectGoAheadRoutes)
	app.route('/api/objects', objectNextStepRoutes)
	app.route('/api/objects', objectsRoutes)
	app.route('/api/briefing', briefingRoutes)
	app.route('/api/public/landing-events', publicLandingEventsRoutes)
	app.route('/api/public/bet-strategist', publicBetStrategistRoutes)
	app.route('/api/admin/landing-funnel', adminLandingFunnelRoutes)
	// R11-A · workspace-scoped admin re-run of linkedin identity enumeration.
	// Not surfaced as an MCP tool per spec §10 R11 item 3 — humans/ops only.
	app.route('/api/admin/linkedin-unipile', adminLinkedinUnipileRoutes)
	app.route('/api/actors', actorsRoutes)
	app.route('/api/actors', actorCheckerRoleRoutes)
	app.route('/api/actors', actorWorkRoleRoutes)
	app.route('/api/auth', authRoutes)
	app.route('/api/device-auth', deviceAuthRoutes)
	app.route('/api/account', accountRoutes)
	app.route('/api/account/api-keys', apiKeysRoutes)
	app.route('/api/actors', actorAvatarRoutes)
	app.route('/api/link-previews', linkPreviewImageRoutes)
	// State and author of a GitHub pull request or issue link, for an owner this workspace is connected to.
	app.route('/api/github-link-lookup', githubLinkLookupRoutes)
	app.route('/api/actors', agentSkillsRoutes)
	app.route('/api/actors', agentSkillAttachmentsRoutes)
	app.route('/api/actors', agentUseCasesRoutes)
	app.route('/api/work', workReportRoutes)
	app.route('/api/workspaces', workspacesRoutes)
	app.route('/api/workspaces', workspaceSkillsRoutes)
	app.route('/api/invites', workspaceInvitationsRoutes)
	app.route('/api/relationships', relationshipsRoutes)
	app.route('/api/triggers', triggersRoutes)
	app.route('/api/trash', trashRoutes)
	app.route('/api/loops', loopsRoutes)
	app.route('/api/data', dataQueryRoutes)
	// linkedin-unipile connect + callback use LinkedIn's Hosted Auth Wizard, NOT
	// OAuth2 — so this dedicated route file handles /connect + /callback for
	// that provider directly. Mounted BEFORE the generic /api/integrations so
	// the more-specific prefix wins Hono's trie; without this, the generic
	// /{provider}/connect handler would try to build an OAuth2 authorization
	// URL for linkedin-unipile and fail.
	// The /mcp subtree is registered BEFORE the provider's own routes so the
	// more specific prefix wins the trie — same ordering as Slack's below.
	// Skjald's one-click connect has its own two routes under /skjald; mounted before the generic catch-all.
	app.route('/api/integrations/skjald', integrationsSkjaldConnectRoutes)
	// Deepdots connects from an email and password form, not an OAuth redirect.
	app.route('/api/integrations/deepdots', integrationsDeepdotsRoutes)
	// A self-hosted WordPress site connects from a site address and application password form.
	app.route('/api/integrations/wordpress-self-hosted', integrationsWordpressSelfHostedRoutes)
	// iCloud connects from an Apple ID and app-specific password form.
	app.route('/api/integrations/icloud', integrationsICloudRoutes)
	app.route('/api/integrations/linkedin-unipile/mcp', integrationsLinkedinMcpRoutes)
	app.route('/api/integrations/linkedin-unipile', integrationsLinkedinRoutes)
	// google-meet MCP surface — same trie-ordering constraint as linkedin's:
	// mount the /mcp subtree BEFORE the generic /api/integrations catch-all.
	app.route('/api/integrations/google-meet/mcp', integrationsGoogleMeetMcpRoutes)
	// google-drive MCP surface — same ordering constraint as google-meet's above.
	app.route('/api/integrations/google-drive/mcp', integrationsGoogleDriveMcpRoutes)
	app.route('/api/integrations/google', integrationsGoogleDisconnectRoutes)
	// folder watches list + stop for the Drive detail page; its own prefix, so the
	// generic /api/integrations/{provider}/... routes never see these paths.
	app.route('/api/integrations/google-drive', integrationsGoogleDriveRoutes)
	app.route('/api/integrations/deepdots/mcp', integrationsDeepdotsMcpRoutes)
	app.route('/api/integrations/wordpress-self-hosted/mcp', integrationsWordpressSelfHostedMcpRoutes)
	app.route('/api/integrations/icloud/mcp', integrationsICloudMcpRoutes)
	app.route('/api/integrations/microsoft/mcp', integrationsMicrosoftMcpRoutes)
	app.route('/api/integrations/google-search-console/mcp', integrationsGoogleSearchConsoleMcpRoutes)
	// youtube MCP surface — same ordering constraint as google-meet's above.
	app.route('/api/integrations/youtube/mcp', integrationsYoutubeMcpRoutes)
	app.route('/api/custom-mcp-servers', customMcpServersRoutes)
	app.route('/api/dinero-review', dineroReviewRoutes)
	app.route('/api/integrations', integrationsKeychainRoutes)
	app.route('/api/integrations', integrationsOAuthAppRoutes)
	app.route('/api/keychain', keychainAdminRoutes)
	app.route('/api/integrations', integrationsGrantsRoutes)
	app.route('/api/integrations', integrationsReadmeRoutes)
	app.route('/api/integrations', integrationsGatewayRoutes)
	// Gmail send (the gmail_send_email tool's route), before the generic catch-all.
	app.route('/api/integrations/gmail', integrationsGmailRoutes)
	// Native calendar reads (the google_calendar_* tool routes), before the generic catch-all.
	app.route('/api/integrations/google-calendar', integrationsGoogleCalendarRoutes)
	// Resend send (the resend_send_email tool's route); the gateway holds the MCP's own send tools.
	app.route('/api/integrations/resend', integrationsResendRoutes)
	app.route('/api/integrations', integrationsRoutes)
	app.route('/api/integrations/slack/mcp', integrationsSlackMcpRoutes)
	// Who may send what without a person approving it; human admins and owners write.
	// Pilot flows hold outbound steps: the MCP server and the GitHub relay ask here before one runs.
	app.route('/api/pilot-gate', pilotGateRoutes)
	// The one path from an agent container to GitHub: holds the installation token and runs the
	// gate on writes (mandates spec, task 11).
	app.route('/api/github-proxy', githubProxyRoutes)
	app.route('/api/rehearsal', rehearsalRoutes)
	// The records of every gate decision, the Why view and the Replay. Reads only.
	app.route('/api/gate-records', gateRecordsRoutes)
	// The one autonomy page: the ladder, the exception rows, floors, offers and the replay preview.
	app.route('/api/mandates', mandatesRoutes)
	app.route('/api/access', accessStopsRoutes)
	app.route('/api/guardrails', guardrailsRoutes)
	// Stripe webhook mounted at /api/webhooks/stripe BEFORE the integrations
	// catchall (`/api/webhooks/:provider`) so the more-specific match wins.
	// Stripe is billing, not an integration provider.
	app.route('/api/webhooks/stripe', stripeWebhookRoutes)
	app.route('/api/marketplace', marketplaceLoopsRoutes)
	app.route('/api/mini-apps', miniAppRegenRoutes)
	// Receipt email delivery, signed by Resend. More specific than the catchall below, mounted first.
	app.route('/api/webhooks', receiptWebhookApp)
	// Opens and clicks on the daily mail, signed by Resend. Also more specific than the catchall.
	app.route('/api/webhooks', mailEventsWebhookApp)
	app.route('/api/webhooks', webhookApp)
	app.route('/api/receipt-intake', receiptUploadApp)
	app.route('/api/receipt-intake', receiptIntakeRoutes)
	app.route('/api/billing', billingRoutes)
	// Only exists on stacks that set MASKIN_TEST_GRANT_TOKEN (CI's E2E run).
	// Unmounted — not merely guarded — everywhere else, so production 404s.
	if (isTestGrantEnabled()) {
		app.route('/api/test-grants', testGrantsRoutes)
	}
	app.route('/api/internal/agent-servers', agentServerReconcileRoutes)
	app.route('/api/internal/mcp-guard', mcpGuardRoutes)
	app.route('/api/events', eventsRoutes)
	app.route('/api/events', historyExportRoutes)
	app.route('/api/conversations', conversationsRoutes)
	app.route('/api/search', searchRoutes)
	app.route('/api/sessions', sessionsRoutes)
	app.route('/api/work', workRoutes)
	app.route('/api/notifications', notificationsRoutes)
	app.route('/api/for-you', forYouRoutes)
	app.route('/api/youtube/actions', youtubeActionsRoutes)
	app.route('/api/devices', devicesRoutes)
	app.route('/api/notification-preferences', notificationPreferencesRoutes)
	app.route('/api/email/stop', emailStopRoutes)
	app.route('/api/email/pick-dismiss', emailPickRoutes)
	app.route('/api/email/digest-feedback', emailDigestFeedbackRoutes)
	app.route('/api/live-activities', liveActivitiesRoutes)
	app.route('/api/web-push', webPushRoutes)
	app.route('/api/subscriptions', subscriptionsRoutes)
	app.route('/api/graph', graphRoutes)
	app.route('/api/imports', importsRoutes)
	app.route('/api/installed-loops', installedLoopsRoutes)
	app.route('/api/files', filesRoutes)
	// Mounted at the same prefix — Hono composes multiple sub-apps at one
	// prefix so the nested /:id/comments paths sit under the existing files
	// surface without touching files.ts.
	app.route('/api/files', fileCommentsRoutes)
	app.route('/api/files', fileProposalsRoutes)
	app.route('/api/files', fileSignRoutes)
	app.route('/api/extensions', extensionsRoutes)
	app.route('/api/claude-oauth', claudeOauthRoutes)
	// The consent and connections API for the Claude connector. Behind authMiddleware like the rest
	// of /api, and refused for Claude's own (mat_) tokens.
	app.route('/api/oauth', oauthRoutes)
	app.route('/api/telemetry', telemetryRoutes)
	app.route('/api/telemetry', telemetryClientRoutes)
	app.route('/api/user-display-settings', userDisplaySettingsRoutes)
	app.route('/api/saved-views', savedViewsRoutes)
	app.route('/api/feature-flags', featureFlagsRoutes)
	app.route('/api/desktop', desktopRoutes)
	// app.route('/api/desktop/teach', desktopTeachRoutes)
	app.route('/api/voice-sessions', voiceSessionsRoutes)
	app.route('/api/transcriptions', transcriptionsRoutes)

	if (options.includeExtensions !== false) {
		const moduleEnv = { db, notifyBridge, sessionManager, agentStorage, storageProvider }
		for (const ext of getAllModules()) {
			if (ext.routes) {
				try {
					app.route(`/api/m/${ext.id}`, ext.routes(moduleEnv))
				} catch (err) {
					logger.error('Failed to mount extension routes', {
						extensionId: ext.id,
						error: String(err),
						stack: err instanceof Error ? err.stack : undefined,
					})
				}
			}
		}
	}

	app.route('/mcp', mcpRoutes)

	// Claude sign-in discovery documents. Mounted before the SPA fallthrough below, which would
	// otherwise answer these paths with index.html.
	app.route('/', oauthDiscoveryRoutes)

	// Domain proof for the ChatGPT app listing. 404 until OPENAI_APPS_CHALLENGE is set.
	app.route('/', openaiAppsChallengeRoutes)

	// Client ID Metadata Document for Vercel's MCP sign-in. Public, and before the SPA fallthrough for
	// the same reason as the discovery documents above.
	app.route('/', oauthClientMetadataRoutes)

	// The consent page is a web route (apps/web/src/routes/oauth.authorize.tsx), served by the SPA
	// fallthrough below. A page with an Allow button is a clickjacking target, so it refuses to be
	// framed. Registered here, ahead of serveStatic and the SPA fallback, so both answers carry it.
	const refuseFraming: MiddlewareHandler = async (c, next) => {
		c.header('Content-Security-Policy', "frame-ancestors 'none'")
		c.header('X-Frame-Options', 'DENY')
		await next()
	}
	app.use('/oauth/authorize', refuseFraming)
	app.use('/oauth/authorize/*', refuseFraming)

	// POST /oauth/token (public: the one-time code or refresh token is the credential). Same reason
	// for the position: the SPA fallthrough below would otherwise swallow the path.
	app.route('/', oauthTokenRoutes)

	// Public method-site routes — mounted BEFORE the SPA static fallthrough
	// below so `/method/*` never falls through to `index.html`. The editorial
	// layer inlines the `method_site_pageview` script from
	// `lib/analytics/method-site-pageview` in every rendered page so T2's
	// ship metric keeps firing.
	app.route('/method', methodRoutes)

	// Universal links for the native app. Served here (not from web/dist) so the SPA catch-all
	// below can never shadow it. 404 until APPLE_TEAM_ID is set, so nothing is advertised half-configured.
	app.get('/.well-known/apple-app-site-association', (c) => {
		const body = buildAppleAppSiteAssociation(process.env.APPLE_TEAM_ID)
		if (!body) return c.json(createApiError('NOT_FOUND', 'Not configured'), 404)
		return c.body(JSON.stringify(body), 200, { 'Content-Type': 'application/json' })
	})

	app.doc31('/api/openapi.json', getOpenApiConfig(port))

	const staticDir =
		options.staticDir ??
		process.env.STATIC_DIR ??
		path.resolve(import.meta.dirname ?? __dirname, '../../web/dist')
	if (fs.existsSync(staticDir)) {
		logger.info(`Serving static files from ${staticDir}`)
		// No CDN in front of the second host, so the origin has to say how long a file lives.
		// Vite names everything under /assets by content hash, so those never change; /fonts
		// files keep their names and get a day.
		app.use('/assets/*', cacheWhenFound('public, max-age=31536000, immutable'))
		app.use('/fonts/*', cacheWhenFound('public, max-age=86400'))
		// The page file names the current hashed bundle, so a copy kept by a browser or the CDN
		// keeps showing an old build. no-cache lets it store the file but ask every load.
		app.use('/', cacheWhenFound(INDEX_HTML_CACHE_CONTROL))
		app.use('/index.html', cacheWhenFound(INDEX_HTML_CACHE_CONTROL))
		app.use(
			'*',
			serveStatic({
				root: path.relative(process.cwd(), staticDir),
			}),
		)
		app.get('*', (c) => {
			// A path under /assets/ or /fonts/, or one naming a static file, is a missing file
			// rather than a client route. Answering it with index.html and a 200 lets a CDN cache
			// HTML under a .js URL (Cloudflare caches by extension, 4h), so every browser that loads
			// the module script gets "MIME type of text/html" and a blank page until it expires.
			// This happens when a request for a new bundle lands before the new build is live.
			if (STATIC_FILE_PATH_RE.test(c.req.path)) {
				c.header('Cache-Control', 'no-store')
				return c.json(createApiError('NOT_FOUND', 'File not found'), 404)
			}
			try {
				const html = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf-8')
				c.header('Cache-Control', INDEX_HTML_CACHE_CONTROL)
				return c.html(html)
			} catch {
				return c.json(createApiError('NOT_FOUND', 'Page not found'), 404)
			}
		})
	}

	return app
}
