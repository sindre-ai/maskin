import './lib/sentry'
import './extensions'
import type { Server } from 'node:http'
import path from 'node:path'
import { serve } from '@hono/node-server'
import type { NodeWebSocket } from '@hono/node-ws'
import {
	captureConnectionSnapshot,
	countStalledQueries,
	createDb,
	createInFlight,
	describeInFlight,
	syncAgentServersFromEnv,
} from '@maskin/db'
import { actors, sessions } from '@maskin/db/schema'
import { PgNotifyBridge } from '@maskin/realtime'
import { S3StorageProvider } from '@maskin/storage'
import { eq, sql } from 'drizzle-orm'
import { createApp } from './app-factory'
import { EventSealJob } from './jobs/event-seals'
import { FileUploadReaperJob } from './jobs/file-upload-reaper'
import { HeldSendSweeperJob } from './jobs/held-send-sweeper'
import { ChainSnapshotJob } from './jobs/keychain-chain-snapshot'
import { KeychainUndoSweeperJob } from './jobs/keychain-undo-sweeper'
import { LumaRegistrationsSyncJob } from './jobs/luma-registrations-sync'
import { PurgeIdempotencyJob } from './jobs/purge-idempotency'
import { RotateDeksJob } from './jobs/rotate-deks'
import { StripePaymentSyncJob } from './jobs/stripe-payment-sync'
import { TelnyxRecordingSyncJob } from './jobs/telnyx-recording-sync'
import { TrashPurgeJob } from './jobs/trash-purge'
import { UpgradeLegacyCredentialsJob } from './jobs/upgrade-legacy-credentials'
import { ViesSchedulerJob } from './jobs/vies-scheduler'
import { YoutubeActionsSweepJob } from './jobs/youtube-actions-sweep'
import { agentBaseWarmupSkipReason } from './lib/agent-base-warmup'
import { emitInstallCompleted } from './lib/analytics/install-telemetry'
import { configurePosthogPrivacy, warnIfPosthogKeyUnset } from './lib/analytics/posthog'
import { STALLED_QUERY_AFTER_MS, resolveDbPoolConfig } from './lib/db-pool-config'
import {
	isDbWatchdogEnabled,
	resolveDbWatchdogFailAfterMs,
	startDbWatchdog,
} from './lib/db-watchdog'
import { runDefaultHeartbeatBackfillOnBoot } from './lib/default-heartbeat-boot'
import { canAccessDesktop } from './lib/desktop-access'
import {
	type DevBootstrapResult,
	maybeBootstrapDev,
	seedMarketplaceIfEmpty,
	seedMarketplaceLoops,
} from './lib/dev-bootstrap'
import { runDraftApprovalSkillBackfillOnBoot } from './lib/draft-approval-skill-boot'
import { DRAIN_DEADLINE_MS, drainServer, resolveDrainDelayMs } from './lib/drain'
import { registerHeldSendSenders } from './lib/held-sends/senders'
import { migrateAgentToolServers } from './lib/integrations/migrate-agent-tool-servers'
import { migrateCustomServerToolLists } from './lib/integrations/migrate-custom-server-tool-lists'
import { moveCopiesOntoIntegrations } from './lib/integrations/move-copies-to-integrations'
import { repopulateLinkedInMcpRegistryOnBoot } from './lib/integrations/providers/linkedin-unipile/boot-repopulation'
import { assertKeychainKeyConfig } from './lib/keychain-kms'
import { logger } from './lib/logger'
import { readiness } from './lib/readiness'
import { recordDbTime, setRouteTimingSink } from './lib/request-timing'
import { createRouteTimingStore } from './lib/route-timing-store'
import { withRunTiming } from './lib/run-timing'
import { runSeededSkillSyncOnBoot } from './lib/seeded-skill-boot'
import { warmStripeSeatPriceIds } from './lib/stripe'
import { isWorkspaceMember } from './lib/workspace-auth'
import { initMcpRateLimit, stopMcpRateLimit } from './routes/mcp'
import { fetchServerHealth } from './services/agent-server-client'
import { AgentStorageManager } from './services/agent-storage'
import { ApnsSender } from './services/apns'
import { AskEscalation } from './services/ask-escalation'
import { BlockedToolCallsCleaner } from './services/blocked-tool-calls-cleaner'
import { BriefCacheCleaner } from './services/brief-cache-cleaner'
import { BriefingEmailScheduler } from './services/briefing-email-scheduler'
import { BriefingPushScheduler } from './services/briefing-push-scheduler'
import { CapabilityScanner } from './services/capability-scanner'
import { DailyBudgetCardScheduler } from './services/daily-budget-card-scheduler'
import { DailyBudgetSummaryScheduler } from './services/daily-budget-events'
import { DecisionDefaultWake } from './services/decision-default-wake'
import { DecisionEvidenceSweep } from './services/decision-evidence-sweep'
import { handleDesktopStreamUpgrade, isDesktopStreamRequest } from './services/desktop-relay'
import { DriveWatchRenewer } from './services/drive-watch-renewer'
import { DriverWaker } from './services/driver-wake'
import { FlowActivityNotifier } from './services/flow-activity'
import { GmailWatchRenewer } from './services/gmail-watch-renewer'
import { GscSyncScheduler } from './services/gsc-sync-scheduler'
import { createHeldSessionRelease } from './services/held-session-release'
import { LifecyclePushScheduler } from './services/lifecycle-push-scheduler'
import { LiveActivityFanout } from './services/live-activity-push'
import { LoopVersionPusher } from './services/loop-version-pusher'
import { MeetTranscriptReconciler } from './services/meet-transcript-reconciler'
import { MeetWatchRenewer } from './services/meet-watch-renewer'
import { MicrosoftSyncScheduler } from './services/microsoft-sync-scheduler'
import { NextStepSweep } from './services/next-step-sweep'
import { NoAgentServerAlarm, queueWaitReader } from './services/no-agent-server-alarm'
import { NotificationPushFanout } from './services/notification-push'
import { OAuthSweeper } from './services/oauth-sweeper'
import { OpenRouterBalanceMonitor } from './services/openrouter-balance-monitor'
import { OrphanThreadDetector } from './services/orphan-thread-detector'
import { PosthogAccountSync } from './services/posthog-account-sync'
import { ResendDomainVerifier } from './services/resend-domain-verifier'
import { RuntimeTelemetry } from './services/runtime-telemetry'
import { SessionContinuation } from './services/session-continuation'
import { SessionDispatchQueue } from './services/session-dispatch-queue'
import { SessionDispatcher } from './services/session-dispatcher'
import { configureSessionLifecycle } from './services/session-lifecycle'
import { SessionManager } from './services/session-manager'
import { SessionRetryScheduler } from './services/session-retry-scheduler'
import { SessionSelfHealJob } from './services/session-self-heal-job'
import { ShadowJudgeScheduler } from './services/shadow-judge-scheduler'
import { StageTaskCreator } from './services/stage-tasks'
import { StalledWorkSweep } from './services/stalled-work'
import { SupportChatEmailScheduler } from './services/support-chat-email-scheduler'
import { CommentDispatcher, TriggerRunner } from './services/trigger-runner'
import { heldVoiceCallIds } from './services/voice-realtime-call'
import {
	VoiceSessionTimeoutSweeper,
	endHeldVoiceSessions,
} from './services/voice-session-timeout-sweeper'
import { VoiceToolCallLogCleaner } from './services/voice-tool-call-log-cleaner'
import { WebPushSender } from './services/web-push'
import { WebhookDeliveriesCleaner } from './services/webhook-deliveries-cleaner'
import { WebhookDeliveriesReconciler } from './services/webhook-deliveries-reconciler'
import { createWorkspaceDesktopService } from './services/workspace-desktop'
import { WorkspaceUsageSnapshotScheduler } from './services/workspace-usage-snapshot'

// Database connection — POSTGRES_URL takes priority over DATABASE_URL
const databaseUrl = process.env.POSTGRES_URL || process.env.DATABASE_URL
if (!databaseUrl) {
	throw new Error('POSTGRES_URL or DATABASE_URL environment variable is required')
}
// Say when the pool fills up and when a query gets no answer, so a "whole app hangs" incident
// shows whether queries were queuing behind connections that never came back.
const POOL_SATURATED_LOG_INTERVAL_MS = 30_000
let lastPoolSaturatedLogAt = 0
// At most one connection snapshot a minute, however many queries time out.
const STALL_SNAPSHOT_INTERVAL_MS = 60_000
let lastStallSnapshotAt = 0
const { poolSize: dbPoolSize, shedAt: dbShedAt } = resolveDbPoolConfig(process.env)
/** Queries sent and not yet answered, with when each was sent; the load-shedding check reads it. */
const dbLoad = createInFlight()
const db = createDb(databaseUrl, {
	poolSize: dbPoolSize,
	inFlight: dbLoad,
	onQuery: recordDbTime,
	onPoolRecycled: ({ runningQueries, sql, reason }) => {
		logger.warn(
			reason === 'read_only'
				? 'DB pool replaced: a write was refused as read-only, so the connections are on a node that is no longer the primary'
				: 'DB pool replaced: a query got no answer and the database was not busy',
			{ runningQueries, sql, reason },
		)
	},
	onQueryRetry: ({ sql }) => {
		logger.info('DB read sent again on another connection after it got no answer', { sql })
	},
	onQueryTimeout: ({ timeoutMs, inFlight, sql, willRetry }) => {
		// A read that is sent again usually succeeds, and then nobody saw an error: a warning is
		// enough. The error (and its Sentry issue) is for a query that was given up on.
		const log = willRetry ? logger.warn : logger.error
		log('DB query got no response', {
			timeoutMs,
			inFlight,
			poolSize: dbPoolSize,
			sql,
			willRetry,
		})
		// Ask the database itself what its connections are doing, from a connection of our own,
		// so the next stall leaves that evidence in the logs before anyone redeploys.
		const now = Date.now()
		if (now - lastStallSnapshotAt < STALL_SNAPSHOT_INTERVAL_MS) return
		lastStallSnapshotAt = now
		captureConnectionSnapshot(databaseUrl).then(
			(rows) => logger.warn('DB connection snapshot after a stalled query', { rows }),
			(err) =>
				logger.warn('DB connection snapshot failed', {
					error: err instanceof Error ? err.message : String(err),
				}),
		)
	},
	onSaturated: (inFlight) => {
		const now = Date.now()
		if (now - lastPoolSaturatedLogAt < POOL_SATURATED_LOG_INTERVAL_MS) return
		lastPoolSaturatedLogAt = now
		logger.warn('DB pool saturated: new queries wait for a connection', {
			inFlight,
			poolSize: dbPoolSize,
			// What is in the pool right now, so the log names the holder instead of just the count.
			queries: describeInFlight(dbLoad),
		})
	},
})

// Optional second login for workspace requests: a role with no owner rights and no BYPASSRLS, so
// the workspace policies on the core tables apply (docs/runbooks/tenant-isolation.md). Unset, every
// request uses the owner connection above, as before. Pointing it back at the owner login, or
// unsetting it, is the whole rollback.
const runtimeDatabaseUrl = process.env.RUNTIME_DATABASE_URL
const runtimeDb = runtimeDatabaseUrl
	? createDb(runtimeDatabaseUrl, { poolSize: dbPoolSize, onQuery: recordDbTime })
	: undefined
if (runtimeDb) logger.info('Workspace requests run on the runtime database login')

// A malformed KEYCHAIN_MASTER_KEY must stop the process here, not surface on the
// first credential read.
assertKeychainKeyConfig()

warnIfPosthogKeyUnset()
configurePosthogPrivacy(db)

// Keep the once-a-minute route timing counts for 30 days. A failed write is logged, never thrown.
setRouteTimingSink(createRouteTimingStore(db))

// Sync agent-server pool from env on every startup.
// Set AGENT_SERVERS=url1|secret1,url2|secret2 to register boxes.
try {
	const synced = await syncAgentServersFromEnv(db, process.env)
	if (synced.length > 0) {
		logger.info('Agent servers synced from env', {
			count: synced.length,
			urls: synced.map((s) => s.url),
		})
	} else if (process.env.NODE_ENV === 'production') {
		logger.warn('No agent servers configured — set AGENT_SERVERS=url1|secret1,url2|secret2')
	}
} catch (err) {
	logger.error('Failed to sync agent servers from env', {
		error: err instanceof Error ? err.message : String(err),
	})
}

// Repopulate the in-process LinkedIn MCP fan-out registry from every active
// `linkedin-unipile` credential in the DB. Fire-and-forget on purpose:
// every Coolify redeploy of apps/dev wipes the registry, and until this
// runs `tools/list` on the LinkedIn MCP returns zero tools for a workspace
// with an active credential — but boot must not block on Unipile latency
// either, and the self-heal path in the /mcp route covers any credential
// whose enumeration hasn't landed by the time the first request arrives.
repopulateLinkedInMcpRegistryOnBoot(db).catch((err) => {
	logger.error('linkedin-unipile boot repopulation: unexpected failure', {
		error: err instanceof Error ? err.message : String(err),
	})
})

// Real-time: PG NOTIFY → SSE bridge
// LISTEN/NOTIFY requires a direct (session-mode) connection when using a connection
// pooler in transaction mode. Set DATABASE_URL_DIRECT to a non-pooled connection string.
const notifyBridge = new PgNotifyBridge(process.env.DATABASE_URL_DIRECT || databaseUrl)
// Awaited: /api/ready must not say ready before the bridge listens (events would be missed).
try {
	await notifyBridge.start()
	readiness.notifyBridgeStarted = true
	logger.info('PG NOTIFY bridge started')
} catch (err) {
	logger.error('PG NOTIFY bridge failed to start — exiting', { error: String(err) })
	process.exit(1)
}

// S3-compatible storage (SeaweedFS for dev, any S3 service in production)
const storageProvider = new S3StorageProvider({
	endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:8333',
	bucket: process.env.S3_BUCKET ?? 'agent-files',
	accessKeyId: process.env.S3_ACCESS_KEY ?? 'admin',
	secretAccessKey: process.env.S3_SECRET_KEY ?? 'admin',
	region: process.env.S3_REGION ?? 'us-east-1',
	publicEndpoint: process.env.S3_PUBLIC_ENDPOINT || undefined,
})

try {
	await storageProvider.ensureBucket()
} catch (err) {
	logger.error(
		'Failed to initialize S3 bucket — agent file operations will fail until S3 is available',
		{
			error: err instanceof Error ? err.message : String(err),
		},
	)
}

const agentStorage = new AgentStorageManager(storageProvider, db)

const runtimeTelemetry = new RuntimeTelemetry({
	apiKey: process.env.POSTHOG_API_KEY,
	host: process.env.POSTHOG_HOST,
})

const sessionManager = new SessionManager(db, storageProvider, runtimeTelemetry)
sessionManager.setAgentBaseBuildContext(
	path.resolve(import.meta.dirname ?? __dirname, '../../../docker/agent-base'),
)
runtimeTelemetry.startGaugeLoop(() => sessionManager.getConcurrencyByAgentServer())

// The one entry point for starting a session — every wrapper (chat, trigger,
// REST, MCP, onboarding, self-spawn) routes through startSession(). See
// apps/dev/src/services/session-lifecycle.ts + tech spec §14.
configureSessionLifecycle({ db, sessionManager })

const port = Number(process.env.PORT) || 3000

// Voice v1 needs a WebSocket upgrade path next to the HTTP routes. createApp
// builds the socket handle (it owns the app instance); we hold it here and
// attach it to the server once serve() returns it, below.
let nodeWebSocket: NodeWebSocket | undefined
const app = createApp(
	{
		db,
		notifyBridge,
		sessionManager,
		agentStorage,
		storageProvider,
		runtimeDb,
		dbBackedUp: () => countStalledQueries(dbLoad, STALLED_QUERY_AFTER_MS, dbShedAt) >= dbShedAt,
	},
	{
		port,
		onNodeWebSocket: (ws) => {
			nodeWebSocket = ws
		},
	},
)

sessionManager.start().then(() => {
	logger.info('Session manager started')
})

const triggerRunner = new TriggerRunner(db, notifyBridge, sessionManager)
// Fail fast if trigger-runner cannot boot — a boot failure here is almost
// always loadCooldowns / loadSuppressions unable to read the persisted state,
// and running with empty Maps against a live DB reintroduces the deploy-wipe
// bug (bet #7). Refusing to start is safer than silently masking it.
triggerRunner
	.start()
	.then(() => {
		readiness.triggerRunnerStarted = true
		logger.info('Trigger runner started')
	})
	.catch((err) => {
		logger.error('Trigger runner failed to start — exiting', { error: String(err) })
		process.exit(1)
	})

const commentDispatcher = new CommentDispatcher(db, notifyBridge, sessionManager)
commentDispatcher.start()

// Wakes the driver when its child tasks close, a blocker clears, its object is moved by someone
// else or a decision card expires.
// It also hands every run that ended to the continuation, which starts the next run on a task that
// still has an open, due next step (FEATURE_SESSION_CONTINUE=0 turns that off).
const sessionContinuation = new SessionContinuation(db)
const driverWaker = new DriverWaker(db, notifyBridge, { sessionEnd: sessionContinuation })
driverWaker.start()

// Creates a flow stage's standard tasks (metadata.stage_tasks on the flow) when an object enters the
// stage. Does nothing for a flow with no list for the stage.
const stageTaskCreator = new StageTaskCreator(db, notifyBridge)
stageTaskCreator.start()

// Finds objects with an overdue or missing next step and wakes their driver. Looks at every
// workspace, and is record-only in a workspace until it has been swept there for 3 days.
const nextStepSweep = new NextStepSweep(db, { continuation: sessionContinuation })
nextStepSweep.start()

// Carries out the default on silence of a decision card whose deadline passed with no answer.
const decisionDefaultWake = new DecisionDefaultWake(db)
decisionDefaultWake.start()

// Escalates once an ask to a person that ran out with no answer and no default, and wakes the
// agent that asked. Does nothing unless the workspace has the ask-expiry flag.
const askEscalation = new AskEscalation(db)
askEscalation.start()

// Marks edits, ignored drafts and reverted moves on the decision record. Plain code over events,
// no model call. Only looks at workspaces with the decisions module.
const decisionEvidenceSweep = new DecisionEvidenceSweep(db)
decisionEvidenceSweep.start()

const apnsSender = new ApnsSender(db)
const webPushSender = new WebPushSender(db)
const notificationPush = new NotificationPushFanout(db, notifyBridge, [apnsSender, webPushSender])
notificationPush.start()

const flowActivity = new FlowActivityNotifier(db, notifyBridge)
flowActivity.start()

const liveActivityPush = new LiveActivityFanout(db, notifyBridge, apnsSender, {
	turns: sessionManager,
})
liveActivityPush.start()

const gmailWatchRenewer = new GmailWatchRenewer(db)
gmailWatchRenewer.start()
logger.info('Gmail watch renewer started')

const gscSyncScheduler = new GscSyncScheduler(db)
gscSyncScheduler.start()
logger.info('GSC sync scheduler started')

const microsoftSyncScheduler = new MicrosoftSyncScheduler(db)
microsoftSyncScheduler.start()
logger.info('Microsoft sync scheduler started')

const meetWatchRenewer = new MeetWatchRenewer(db)
meetWatchRenewer.start()
logger.info('Meet watch renewer started')

const driveWatchRenewer = new DriveWatchRenewer(db)
driveWatchRenewer.start()
logger.info('Drive watch renewer started')

const resendDomainVerifier = new ResendDomainVerifier(db)
resendDomainVerifier.start()
logger.info('Resend domain verifier started')

const meetTranscriptReconciler = new MeetTranscriptReconciler(db, storageProvider)
meetTranscriptReconciler.start()
logger.info('Meet transcript reconciler started')

const webhookDeliveriesCleaner = new WebhookDeliveriesCleaner(db)
webhookDeliveriesCleaner.start()
logger.info('Webhook deliveries cleaner started')

const blockedToolCallsCleaner = new BlockedToolCallsCleaner(db)
blockedToolCallsCleaner.start()
logger.info('Blocked tool calls cleaner started')

const briefCacheCleaner = new BriefCacheCleaner(storageProvider)
briefCacheCleaner.start()
logger.info('Brief cache cleaner started')

const shadowJudgeScheduler = new ShadowJudgeScheduler(db)
shadowJudgeScheduler.start()
logger.info('Shadow judge scheduler started')

const openRouterBalanceMonitor = new OpenRouterBalanceMonitor(db)
openRouterBalanceMonitor.start()
logger.info('OpenRouter balance monitor started')

const posthogAccountSync = new PosthogAccountSync(db)
posthogAccountSync.start()
logger.info('PostHog account sync started')

const voiceToolCallLogCleaner = new VoiceToolCallLogCleaner(db)
voiceToolCallLogCleaner.start()
logger.info('Voice tool call log cleaner started')
const oauthSweeper = new OAuthSweeper(db)
oauthSweeper.start()
logger.info('OAuth sweeper started')

// §7.6 — session-retry scheduler. Ticks every 30s, reads sessions_retry_at_idx
// for due retry_at rows and fires startSession({retryOf, attemptNumber:N+1,
// callerKind:'internal'}). Killswitch env FEATURE_RETRY_SCHEDULER=0 disables
// the tick without a code roll.
const sessionRetryScheduler = new SessionRetryScheduler(db)
sessionRetryScheduler.start()
logger.info('Session retry scheduler started')

// Backup pull behind the event triggers: every 30 minutes, in code, it restarts stalled work (tasks
// and active bets) with no session on it, lane by lane (services/stalled-work.ts). A workspace with
// a stalled_work trigger runs it there instead. Killswitch FEATURE_BACKUP_PULL=0.
const stalledWorkSweep = new StalledWorkSweep(db)
stalledWorkSweep.start()

// Scheduled pushes. Both only create `notifications` rows; the push fan-out (policy: quiet
// hours, category toggles, rate limits) delivers them. Briefing: killswitch
// FEATURE_BRIEFING_PUSH=0. Lifecycle: off unless PUSH_LIFECYCLE_ENABLED=1.
const briefingPushScheduler = new BriefingPushScheduler(db)
briefingPushScheduler.start()
const lifecyclePushScheduler = new LifecyclePushScheduler(db)
lifecyclePushScheduler.start()
// Summary email (one grouped mail a day). Own query, own claim; killswitch
// FEATURE_BRIEFING_EMAIL: in production only =1 sends, elsewhere =0 stops; the push is left alone.
const briefingEmailScheduler = new BriefingEmailScheduler(db)
briefingEmailScheduler.start()
// Support chat email: one mail to a customer person when a message from the Maskin team has sat
// unread for 15 minutes, at most one per person per chat per hour. Killswitch FEATURE_SUPPORT_CHAT_EMAIL=0.
const supportChatEmailScheduler = new SupportChatEmailScheduler(db)
supportChatEmailScheduler.start()
// Daily budget 1a: one summary event per workspace per day, no model call.
const dailyBudgetSummaryScheduler = new DailyBudgetSummaryScheduler(db)
dailyBudgetSummaryScheduler.start()
// Daily token budget: one For You card per owner at the workspace day start. Only runs for a
// workspace that has set a daily target (off by default).
const dailyBudgetCardScheduler = new DailyBudgetCardScheduler(db)
dailyBudgetCardScheduler.start()
// One workspace_usage_snapshot PostHog event per active workspace per day (percent and tokens).
const workspaceUsageSnapshotScheduler = new WorkspaceUsageSnapshotScheduler(db)
workspaceUsageSnapshotScheduler.start()

// §9.4 — self-heal: back-fills the session_* events row for terminal sessions
// that never got one, and settles remote pauses stuck in `snapshotting`. Ticks
// every 60s; idempotent, so safe on every restart.
const sessionSelfHealJob = new SessionSelfHealJob(db, undefined, (sessionId) =>
	sessionManager.recoverStalledRemotePause(sessionId),
)
sessionSelfHealJob.start()
logger.info('Session self-heal job started')

const webhookDeliveriesReconciler = new WebhookDeliveriesReconciler(db)
webhookDeliveriesReconciler.start()
logger.info('Webhook deliveries reconciler started')

const purgeIdempotencyJob = new PurgeIdempotencyJob(db)
purgeIdempotencyJob.start()

// Trash: after 30 days, remove a deleted row's stored bytes (files, workspace skills)
// and then the trash row itself. Restore is only possible inside that window.
const trashPurgeJob = new TrashPurgeJob(db, storageProvider, agentStorage)
trashPurgeJob.start()
logger.info('Trash purge job started')
const youtubeActionsSweepJob = new YoutubeActionsSweepJob(db, undefined, storageProvider)
youtubeActionsSweepJob.start()
logger.info('Purge idempotency job started')

// Direct uploads: aborts uploads nobody finished and settles ones whose complete
// request died, so no parts or stitched object are left behind.
const fileUploadReaperJob = new FileUploadReaperJob(db, storageProvider)
fileUploadReaperJob.start()
logger.info('File upload reaper started')

// Keychain: flips chat-captured keys from pending_undo to active once the undo
// window has passed. One UPDATE per minute, no key use.
const keychainUndoSweeperJob = new KeychainUndoSweeperJob(db)
keychainUndoSweeperJob.start()
logger.info('Keychain undo sweeper started')

// The undo window: releases sends whose window has passed, once a minute, from the database
// clock. A hold is a database row, so a deploy during the window loses nothing. The senders per
// kind are registered first: a kind with no sender would go back to Ask instead of sending.
registerHeldSendSenders({ storage: storageProvider })
const heldSendSweeperJob = new HeldSendSweeperJob(db)
heldSendSweeperJob.start()
logger.info('Held send sweeper started')

// Telnyx call recordings: downloads every recording Telnyx holds and saves it as a Maskin
// file linked to the person and the outbound loop. No model in the path. Off unless
// TELNYX_RECORDING_SYNC_WORKSPACE_ID, _ACTOR_ID (the agent granted the Telnyx key) and
// _LOOP_ID are set. Optional: _KEY_NAME (Keychain name, default Telnyx), _FROM (earliest
// recording to save, default 2026-11-09).
const telnyxSyncWorkspaceId = process.env.TELNYX_RECORDING_SYNC_WORKSPACE_ID
const telnyxSyncActorId = process.env.TELNYX_RECORDING_SYNC_ACTOR_ID
const telnyxSyncLoopId = process.env.TELNYX_RECORDING_SYNC_LOOP_ID
let telnyxRecordingSyncJob: TelnyxRecordingSyncJob | undefined
if (telnyxSyncWorkspaceId && telnyxSyncActorId && telnyxSyncLoopId) {
	telnyxRecordingSyncJob = new TelnyxRecordingSyncJob(db, storageProvider, {
		workspaceId: telnyxSyncWorkspaceId,
		actorId: telnyxSyncActorId,
		loopId: telnyxSyncLoopId,
		keyName: process.env.TELNYX_RECORDING_SYNC_KEY_NAME || 'Telnyx',
		backfillFrom: new Date(process.env.TELNYX_RECORDING_SYNC_FROM || '2026-11-09T00:00:00Z'),
	})
	telnyxRecordingSyncJob.start()
	logger.info('Telnyx recording sync started')
}

// Stripe payments: reads paid invoices and completed checkouts from our own Stripe account and
// writes a stripe.paid reading on the person whose email matches exactly. No model in the path.
// Off unless STRIPE_PAYMENT_SYNC_WORKSPACE_ID, _ACTOR_ID (the agent granted the Stripe key) and
// _LOOP_ID (where the count of unmatched payments is written) are set. Optional: _KEY_NAME
// (Keychain name, default Stripe), _FROM (earliest payment to read, default 2026-11-01).
const stripeSyncWorkspaceId = process.env.STRIPE_PAYMENT_SYNC_WORKSPACE_ID
const stripeSyncActorId = process.env.STRIPE_PAYMENT_SYNC_ACTOR_ID
const stripeSyncLoopId = process.env.STRIPE_PAYMENT_SYNC_LOOP_ID
let stripePaymentSyncJob: StripePaymentSyncJob | undefined
if (stripeSyncWorkspaceId && stripeSyncActorId && stripeSyncLoopId) {
	stripePaymentSyncJob = new StripePaymentSyncJob(db, {
		workspaceId: stripeSyncWorkspaceId,
		actorId: stripeSyncActorId,
		loopId: stripeSyncLoopId,
		keyName: process.env.STRIPE_PAYMENT_SYNC_KEY_NAME || 'Stripe',
		backfillFrom: new Date(process.env.STRIPE_PAYMENT_SYNC_FROM || '2026-11-01T00:00:00Z'),
	})
	stripePaymentSyncJob.start()
	logger.info('Stripe payment sync started')
}

// Resolve any seat price given as a Stripe lookup key at boot, without blocking
// startup. A bad key is logged with its env var and key here rather than only on
// the first buyer's checkout. Price ids pass through, so production makes no call.
warmStripeSeatPriceIds()

// Luma registrations: every 30 minutes reads the guest list of each Luma event between planned
// and live and writes the approved count as a luma.registrations reading. No model in the path.
// Off unless LUMA_REGISTRATIONS_SYNC_WORKSPACE_ID and _ACTOR_ID (the agent granted the Luma key)
// are set. Optional: _KEY_NAME (Keychain name, default Luma). With no key it logs once and waits.
const lumaSyncWorkspaceId = process.env.LUMA_REGISTRATIONS_SYNC_WORKSPACE_ID
const lumaSyncActorId = process.env.LUMA_REGISTRATIONS_SYNC_ACTOR_ID
if (lumaSyncWorkspaceId && lumaSyncActorId) {
	const lumaRegistrationsSyncJob = new LumaRegistrationsSyncJob(db, {
		workspaceId: lumaSyncWorkspaceId,
		actorId: lumaSyncActorId,
		keyName: process.env.LUMA_REGISTRATIONS_SYNC_KEY_NAME || 'Luma',
	})
	lumaRegistrationsSyncJob.start()
	logger.info('Luma registrations sync started')
}

// Keychain: nightly legacy-to-envelope upgrade. Built but OFF: it does nothing
// unless KEYCHAIN_LEGACY_UPGRADE_ENABLED=true, which waits on the dual-read follow-on.
const upgradeLegacyCredentialsJob = new UpgradeLegacyCredentialsJob(db)
upgradeLegacyCredentialsJob.start()
logger.info('Legacy credential upgrade job scheduled')

// Keychain: nightly re-wrap of every envelope credential read in the last 24 hours
// under a fresh DEK and the current master key (the lazy half of master key rotation).
const rotateDeksJob = new RotateDeksJob(db)
rotateDeksJob.start()
logger.info('DEK rotation job scheduled')

// Keychain: daily audit-chain snapshot into credential_chain_snapshots, plus the verifier.
const chainSnapshotJob = new ChainSnapshotJob(db)
chainSnapshotJob.start()
logger.info('Chain snapshot job scheduled')

// History: every 10 minutes, seal the rows older than 10 minutes so an exported file can be checked.
const eventSealJob = new EventSealJob(db)
eventSealJob.start()
logger.info('History seal job scheduled')

// VIES-hold scheduler: 15-min cron running T+2h reminder + T+24h timeout
// sweeps for the VAT-correct-checkout bet (a9e19ca4). Both sweeps early-return
// when no rows are eligible, so this is a no-op until the webhook starts
// writing rows to the `awaiting_vies` table.
const viesSchedulerJob = new ViesSchedulerJob(db)
viesSchedulerJob.start()
logger.info('VIES scheduler job started')

// Custom MCP servers used to live on each agent. Move them up to the workspace, where grants
// decide who gets them. Idempotent, and a failure here never blocks startup.
migrateAgentToolServers(db)
	.then(({ servers, agents }) => {
		if (servers > 0) logger.info('Moved agent tool servers to the workspace', { servers, agents })
	})
	.catch((err) => logger.error('Agent tool server migration failed', { error: String(err) }))
	// Then a copy of a connected integration's server on an agent becomes a grant on that
	// integration. Only plans and logs names unless MASKIN_MOVE_TOOL_COPIES=apply.
	.then(() => moveCopiesOntoIntegrations(db))
	.then(({ apply, moved, stayed, agents }) => {
		if (moved + stayed > 0) {
			logger.info(
				apply
					? 'Moved agent tool server copies to integrations'
					: 'Dry run of the tool server copy move',
				{ moved, stayed, agents },
			)
		}
	})
	.catch((err) => logger.error('Tool server copy move failed', { error: String(err) }))
	// Then a server's old list of allowed tools becomes tool levels (also for the ones just moved).
	.then(() => migrateCustomServerToolLists(db))
	.then(({ servers }) => {
		if (servers > 0) logger.info('Moved tool server lists to tool levels', { servers })
	})
	.catch((err) => logger.error('Tool server list migration failed', { error: String(err) }))

// One-off: gives every existing agent its default Heartbeat. Does nothing unless
// RUN_HEARTBEAT_BACKFILL=1, runs once per database, and never blocks or fails startup.
void runDefaultHeartbeatBackfillOnBoot(db)

// One-off: gives existing workspaces the draft-approval-tasks skill (skips any that already
// have one). Does nothing unless RUN_DRAFT_APPROVAL_SKILL_BACKFILL is 1 (or dry), runs once per
// database, and never blocks or fails startup.
void runDraftApprovalSkillBackfillOnBoot(db, agentStorage)

// Keeps the seeded Chief of Staff skills in step with the code: gives each existing workspace the
// skill once, then carries later edits of the seeded text into copies nobody has changed. Runs on
// every boot with nothing to switch on, and never blocks or fails startup.
void runSeededSkillSyncOnBoot(db, agentStorage)

const loopVersionPusher = new LoopVersionPusher(db, agentStorage, undefined, storageProvider)
loopVersionPusher.start()
logger.info('Loop version pusher started')

const orphanThreadDetector = new OrphanThreadDetector(db)
orphanThreadDetector.start()
logger.info('Orphan thread detector started')

// Daily capability scan. A server job with no model call.
const capabilityScanner = new CapabilityScanner(db)
capabilityScanner.start()
logger.info('Capability scanner started')
// Voice v1: ends calls whose timeout_at has passed (tab closed with no
// hangup). A no-op until a voice_sessions row exists.
const voiceSessionTimeoutSweeper = new VoiceSessionTimeoutSweeper(db)
voiceSessionTimeoutSweeper.start()
logger.info('Voice session timeout sweeper started')
if (!process.env.MASKIN_VOICE_OPENAI_API_KEY?.trim()) {
	logger.warn('MASKIN_VOICE_OPENAI_API_KEY is unset: voice calls will fail at call start')
}

// Session dispatch queue absorbs backpressure when no agent-server has
// capacity and retries failed dispatches. In production the SessionDispatcher
// is wired as the queue's DispatchFn and SessionManager routes session-start
// through the queue instead of spawning a local Docker container; outside
// production the queue stays inert (every tick parks at no-capacity backoff)
// so local-dev keeps its Docker-based session-manager path unchanged.
const sessionDispatchQueue = new SessionDispatchQueue(db, async () => ({ kind: 'no_capacity' }), {
	// Dispatch exhaustion is otherwise invisible to the user watching the
	// session: the log stream just stops. This puts the reason, and the
	// "start a new session" recovery, into the transcript itself.
	appendSystemLog: (sessionId, content) => sessionManager.insertSystemLog(sessionId, content),
	// In production the dispatch queue — not the createSession promise — is
	// where a workspace's missing LLM credentials surface, so this is the only
	// way the trigger runner learns to stop firing against it.
	onPermanentFailure: ({ workspaceId, reasonCode, noCredentialsConfigured }) =>
		triggerRunner.handleDispatchPermanentFailure(workspaceId, reasonCode, noCredentialsConfigured),
	// Daily budget: lets sessions held at the daily limit go when there is room (most important
	// first). Runs on the queue's tick, throttled; nothing is held outside production.
	beforeClaim: () => releaseHeldSessionsOnTick(),
})
const releaseHeldSessionsOnTick = createHeldSessionRelease({
	db,
	makeDue: (sessionId) => sessionDispatchQueue.makeDue(sessionId),
	freeStartSlots: (workspaceId) => sessionManager.freeStartSlots(workspaceId),
})
if (process.env.NODE_ENV === 'production') {
	const dispatcher = new SessionDispatcher({
		db,
		buildStartRequest: async (sessionId) => {
			const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
			if (!session) return null
			if (session.status !== 'starting' && session.status !== 'pending') return null
			// The session's actor can be hard-deleted between enqueue and dispatch
			// (deleting an actor, uninstalling a loop, or a loop version push all
			// remove agents and their sessions). buildLaunchSpec would throw for
			// that, and the dispatcher classifies ANY throw as a transient failure
			// — so a permanently undispatchable session burned all 5 attempts with
			// backoff before erroring out (Sentry MASKIN-DEV-4, "buildStartRequest
			// threw: Agent not found or not an agent type"). Returning null instead
			// routes it straight to permanent_failure on the first attempt.
			const [agent] = await db
				.select({ type: actors.type })
				.from(actors)
				.where(eq(actors.id, session.actorId))
				.limit(1)
			if (!agent || agent.type !== 'agent') return null
			const spec = await sessionManager.buildLaunchSpec(session)
			return {
				sessionId: session.id,
				image: spec.image,
				env: spec.env,
				// Omitted when empty (switch off): the payload stays byte-identical to today.
				...(spec.secrets.length > 0 && { secrets: spec.secrets }),
				memoryMib: spec.memoryMib,
				cpus: spec.cpus,
				sourceSessionId: session.sourceSessionId ?? undefined,
				// Layer 1 skills provisioning — agent-server materialises the
				// manifest into `<sessionDir>/skills/<name>/` after the S3
				// snapshot restore and before `spawnSession` mounts the dir.
				// Omitted when empty so the payload stays byte-identical to
				// pre-bet behaviour for agents with no attached skills.
				...(spec.skillsManifest.length > 0 && { skills: spec.skillsManifest }),
			}
		},
		// A server whose disk or file storage is failing answers /health with 503 and a
		// reason; the dispatcher then picks another server. SKIP_RED_AGENT_SERVERS=0
		// turns this off without a deploy (default on).
		...(!['0', 'false'].includes((process.env.SKIP_RED_AGENT_SERVERS ?? '').toLowerCase()) && {
			checkServerHealth: (server) => fetchServerHealth(server),
			// A skipped red server is otherwise silent: raise one Sentry error when a start
			// has waited over 10 minutes with every server red.
			onNoEligibleServer: new NoAgentServerAlarm({ getWaitMs: queueWaitReader(db) }).check,
		}),
		// Interactive sessions get no ACTION_PROMPT env var — agent-run.sh's
		// interactive branch reads its first turn from stdin, fed by whatever
		// POSTs /sessions/:id/input. Mirrors session-manager.ts's launchContainer()
		// seed-turn step for the local-Docker path; without this, remotely
		// dispatched interactive sessions boot but their `claude` process blocks
		// forever on stdin, never receiving the user's opening message.
		seedInteractiveTurn: async (sessionId, { firstStart }) => {
			const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
			if (!session || !session.interactive) return
			if (session.actionPrompt.trim().length > 0) {
				const seedTurnMessageId = (
					session.config as { conversation?: { message_id?: number } } | null
				)?.conversation?.message_id
				await sessionManager.writeInput(
					sessionId,
					{
						type: 'user',
						// markDispatched has set startedAt by now: the moment the run left the queue.
						// A resume reuses the row (same createdAt), so it gets no line.
						message: {
							role: 'user',
							content: withRunTiming(session, firstStart ? session.startedAt : null),
						},
					},
					undefined,
					seedTurnMessageId,
				)
			}
			// After the seed turn: deliver chat messages that arrived while the
			// sandbox was booting (buffered by the conversation responder).
			await sessionManager.drainPendingConversationTurns(sessionId).catch((err) =>
				logger.error('Failed to drain buffered conversation turns after remote dispatch', {
					sessionId,
					error: String(err),
				}),
			)
		},
	})
	sessionDispatchQueue.setDispatchFn(dispatcher.dispatch)
	sessionDispatchQueue.setStopRemoteRun(dispatcher.stopRun)
	sessionManager.setDispatchQueue(sessionDispatchQueue)
	logger.info('Session dispatcher wired for production — sessions route to agent-servers')
}
sessionDispatchQueue.start()
logger.info('Session dispatch queue started')

// Logs mcp_rate_limit_config once and starts the 60 second summary. The first
// POST /mcp would build it anyway; doing it here puts the boot line at boot.
initMcpRateLimit()

let shuttingDown = false
// Set once serve() has returned. A stop signal that arrives while the app is still booting has no
// server to drain yet.
const listening: { server?: Server } = {}
const shutdown = async (signal: string, exitCode = 0) => {
	// A second signal while the first is still settling is an operator asking
	// harder, not asking twice. The first gets the graceful path; the second
	// exits now — otherwise a replay wedged on a hung write leaves SIGKILL as
	// the only way out.
	if (shuttingDown) {
		logger.warn(`Received ${signal} while already shutting down; exiting now`)
		process.exit(1)
	}
	shuttingDown = true
	// First thing: /api/ready answers 503 from here on, so the proxy stops sending new requests.
	readiness.shuttingDown = true
	logger.info(`Received ${signal}, shutting down`)
	// Stop taking new work: the trigger runner and comment dispatcher stop listening, so this copy
	// claims no further ticks or mentions, and the jobs that act on shared rows stop with them.
	// Work already claimed is waited for below. (Audit: comment on the "Make cron and mention runs
	// fire once" task.)
	void triggerRunner.stop()
	commentDispatcher.stop()
	sessionRetryScheduler.stop()
	stalledWorkSweep.stop()
	loopVersionPusher.stop()
	viesSchedulerJob.stop()
	shadowJudgeScheduler.stop()
	supportChatEmailScheduler.stop()
	telnyxRecordingSyncJob?.stop()
	stripePaymentSyncJob?.stop()
	sessionDispatchQueue.stop()
	driverWaker.stop()
	stageTaskCreator.stop()
	nextStepSweep.stop()
	decisionDefaultWake.stop()
	askEscalation.stop()
	decisionEvidenceSweep.stop()
	stopMcpRateLimit()
	purgeIdempotencyJob.stop()
	youtubeActionsSweepJob.stop()
	oauthSweeper.stop()
	keychainUndoSweeperJob.stop()
	heldSendSweeperJob.stop()
	fileUploadReaperJob.stop()
	upgradeLegacyCredentialsJob.stop()
	rotateDeksJob.stop()
	chainSnapshotJob.stop()
	eventSealJob.stop()
	notificationPush.stop()
	flowActivity.stop()
	briefingPushScheduler.stop()
	briefingEmailScheduler.stop()
	lifecyclePushScheduler.stop()
	dailyBudgetSummaryScheduler.stop()
	dailyBudgetCardScheduler.stop()
	workspaceUsageSnapshotScheduler.stop()
	liveActivityPush.stop()
	voiceSessionTimeoutSweeper.stop()
	// The drain (DRAIN_DELAY_MS=0 skips it and exits as soon as the jobs are stopped): keep serving
	// for a few seconds, end the open streams so clients reconnect to the new copy, then close the
	// server and wait for requests and claimed dispatch work, at most 15 seconds in all.
	const drainDelayMs = resolveDrainDelayMs(process.env)
	if (drainDelayMs > 0 && listening.server) {
		const drained = await drainServer(listening.server, {
			delayMs: drainDelayMs,
			deadlineMs: DRAIN_DEADLINE_MS,
		})
		logger.info('Drain finished', drained)
	}
	// Only the calls this copy holds: the other copy running during a deploy owns the rest.
	// Rows would otherwise stay live until the sweeper finds them after restart.
	await endHeldVoiceSessions(db, heldVoiceCallIds()).catch((err) =>
		logger.error(
			`Failed to end live voice sessions on shutdown: ${err instanceof Error ? err.message : String(err)}`,
		),
	)
	notifyBridge.stop?.()
	// A turn replay in backoff holds the human's message and nothing else does:
	// its state is in-process, so exiting mid-backoff drops the turn silently.
	// Bounded inside, so a wedged replay cannot block the exit.
	try {
		await sessionManager.turnFinalizer.settleForShutdown()
	} catch (err) {
		// Documented as never throwing, but an unhandled rejection here would
		// skip the exit below and hang the shutdown on a technicality.
		logger.error(
			`Failed to settle in-flight turn replays: ${err instanceof Error ? err.message : String(err)}`,
		)
	}
	// Stops the session watchdog and flushes telemetry; bounded, so a slow flush cannot hold the exit.
	await Promise.race([
		sessionManager.stop().catch(() => {}),
		new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
	])
	process.exit(exitCode)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))

// Safety net: if the database stays unreachable, exit so the supervisor restarts the process with
// a fresh pool. See lib/db-watchdog.ts and docs/runbooks/db-watchdog.md.
if (isDbWatchdogEnabled(process.env)) {
	startDbWatchdog({
		probe: () => db.execute(sql`SELECT 1`),
		shutdown: () => void shutdown('db-watchdog', 1),
		forceExit: (code) => process.exit(code),
		logError: (message, fields) => logger.error(message, fields),
		inFlightCount: () => dbLoad.count,
		failAfterMs: resolveDbWatchdogFailAfterMs(process.env),
	})
	logger.info('DB watchdog started')
}

logger.info(`Starting server on port ${port}`)

let bootstrap: DevBootstrapResult | null = null
try {
	// Before the dev workspace is made: a new workspace installs Knowledge Wiki from the marketplace.
	// (Local dev only. Production syncs the marketplace after the port is open, below.)
	await seedMarketplaceIfEmpty(db)
	bootstrap = await maybeBootstrapDev(db, agentStorage, sessionManager, storageProvider)
	if (bootstrap) {
		logger.info('Dev bootstrap created default actor + workspace', {
			actorEmail: bootstrap.actorEmail,
			workspaceName: bootstrap.workspaceName,
		})
	}
} catch (err) {
	logger.error('Dev bootstrap failed', { error: err instanceof Error ? err.message : String(err) })
}

const server = serve({ fetch: app.fetch, port }, () => {
	const webUrl = 'http://localhost:5173'
	const apiUrl = `http://localhost:${port}`

	const mcpSetup = bootstrap
		? `    claude mcp add maskin -e API_BASE_URL=${apiUrl} -e API_KEY=${bootstrap.apiKey} -e WORKSPACE_ID=${bootstrap.workspaceId} -- pnpm --filter @maskin/mcp start`
		: `    claude mcp add maskin -e API_BASE_URL=${apiUrl} -e API_KEY=<your_api_key> -e WORKSPACE_ID=<your_workspace_id> -- pnpm --filter @maskin/mcp start
    (find your key + workspace id in the UI under Settings)`

	const accountLine = bootstrap
		? ` 👤 ${bootstrap.created ? 'Default account' : 'Account'}: ${bootstrap.actorName} · ${bootstrap.actorEmail}  ·  workspace: "${bootstrap.workspaceName}"
    Rename it any time from the UI (Settings → Profile / Workspace) or via MCP (update_actor / update_workspace).
`
		: ''

	const banner = `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

 🚀 Maskin is running

${accountLine}
 Two ways to get started:

 ① From the browser
    1. Open ${webUrl}/signup and create an account
    2. The UI walks you through the rest

 ② From Claude Code (or any MCP client)
    1. Connect MCP:
${mcpSetup}

    2. In Claude Code, paste one of:
       Configure my Maskin workspace with the "development" template.
       Configure my Maskin workspace with the "growth" template.
       Configure my Maskin workspace with a custom template.

 Docs: README.md  ·  API: ${apiUrl}/api/health  ·  OpenAPI: ${apiUrl}/api/openapi.json

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`
	process.stdout.write(banner)
	// TTV instrumentation: server is reachable on localhost, so this is the
	// canonical "install_completed" moment for the open-source launch bet.
	// Fire-and-forget — never blocks or throws.
	emitInstallCompleted().catch(() => {})
	// Production routes sessions to the agent servers and has no Docker socket, so
	// the build could only fail; the no-Docker dev path is skipped the same way.
	const warmupSkipReason = agentBaseWarmupSkipReason(process.env)
	if (warmupSkipReason) {
		logger.info('Skipping agent-base image warm-up', { reason: warmupSkipReason })
		return
	}
	sessionManager.warmAgentBaseImage().catch((err) => {
		logger.error('Failed to build agent-base image — sessions will fail until image is available', {
			error: err instanceof Error ? err.message : String(err),
		})
	})
})
nodeWebSocket?.injectWebSocket(server)
listening.server = server as Server

// The marketplace sync used to run before the server listened, which held every deploy back by the
// seed's run time. It is idempotent, so running it once the port is open changes nothing but when.
// A failure is logged and never stops the app. Local dev already synced before bootstrap above.
if (process.env.NODE_ENV === 'production') {
	void seedMarketplaceLoops(db).then(
		(result) =>
			logger.info('Marketplace sync', {
				inserted: result.inserted.length,
				updated: result.updated.length,
				unchanged: result.unchanged.length,
				retired: result.retired.length,
			}),
		(err) => logger.error('Marketplace sync failed', { error: String(err) }),
	)
}

// Hono has no WebSocket support, so the workspace-desktop stream is handled on
// the raw http.Server — see services/desktop-relay.ts. Any other upgrade
// request is refused rather than left hanging.
const desktopService = createWorkspaceDesktopService(db)
const httpServer = server as Server
// injectWebSocket (voice) installed its own 'upgrade' listener, and it answers EVERY
// upgrade it is shown: for a path it does not know it passes the request to the HTTP
// app, gets a 401 and closes the socket, before ours could act. So take over: one
// listener that sends desktop stream upgrades to the relay and everything else to the
// voice handler, and no request is ever seen by both.
const voiceUpgradeListeners = httpServer.listeners('upgrade') as Array<(...args: unknown[]) => void>
httpServer.removeAllListeners('upgrade')
httpServer.on('upgrade', (req, socket, head) => {
	if (!isDesktopStreamRequest(req)) {
		for (const listener of voiceUpgradeListeners) listener.call(httpServer, req, socket, head)
		return
	}
	handleDesktopStreamUpgrade(req, socket, head, {
		isMember: (actorId, workspaceId) => isWorkspaceMember(db, actorId, workspaceId),
		canAccess: (actorId, workspaceId, agentId) =>
			canAccessDesktop(db, actorId, workspaceId, agentId),
		locate: (workspaceId, agentId) => desktopService.locate(workspaceId, agentId),
	})
		.then((handled) => {
			if (!handled) socket.destroy()
		})
		.catch((err) => {
			logger.error('Desktop upgrade handler threw', { error: String(err) })
			socket.destroy()
		})
})

export default app
export type AppType = typeof app
