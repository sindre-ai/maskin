import { execFile as execFileCb } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createGzip } from 'node:zlib'

const execFileAsync = promisify(execFileCb)

/** provider → the URL of its own hosted MCP server, for each provider served through the gateway. */
function gatewayUpstreamUrls(): Map<string, string> {
	const out = new Map<string, string>()
	for (const provider of GATEWAY_PROVIDERS) {
		try {
			const resolved = getProvider(provider)
			if (resolved?.config.name !== provider) continue
			const url = (resolved.config.mcp?.server as { url?: unknown } | undefined)?.url
			if (typeof url === 'string' && !url.startsWith('$')) out.set(provider, url)
		} catch {
			// A provider this build does not register has nothing to rewrite.
		}
	}
	return out
}

/** A provider's MCP settings, or undefined for one this build does not register. */
function safeProviderMcp(provider: string) {
	try {
		return getProvider(provider)?.config.mcp
	} catch {
		return undefined
	}
}
import {
	buildGrantsLine,
	buildUseCaseLine,
	loadCapabilityGrants,
	readInstalledUseCases,
} from '@mandat/api'
import { issueApiKey, revokeSessionKeys } from '@maskin/auth'
import type { Database } from '@maskin/db'
import {
	actors,
	agentServers,
	conversationPendingTurns,
	integrations,
	messages,
	objects,
	relationships,
	sessionDispatchAttempts,
	sessionLogs,
	sessions,
	workspaces,
} from '@maskin/db/schema'
import { getLinkedInMcpInstancesForIntegration, instanceSlug } from '@maskin/mcp/linkedin'
import {
	AGENT_PUSH_DIRECTORIES,
	HUMAN_MESSAGE_STYLE,
	type SessionResultFailureReason,
	buildSetModelRequest,
	githubOwnerLoginToEnvKey,
	splitLines,
} from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import {
	type SQL,
	and,
	asc,
	count as countFn,
	desc,
	eq,
	inArray,
	isNotNull,
	isNull,
	lt,
	ne,
	not,
	notInArray,
	or,
	sql,
} from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { resolveChatIdleCloseMs } from '../config/session-idle'
import { notHumanPaused, withoutHumanPauseMarker } from '../lib/agent-pause'
import {
	analyticsStartReason,
	trackAgentSessionCompletedWithSkills,
	trackAgentSessionStartedWithPrompt,
	trackSessionLaunchModel,
	trackSessionSkillLoadFailed,
} from '../lib/analytics/agent-session-events'
import { trackChatSessionRotated } from '../lib/analytics/chat-session-events'
import { trackEuOnlyCallRefused } from '../lib/analytics/eu-only-events'
import { FirstCallObserver, type FirstTurnResult } from '../lib/analytics/first-call-size'
import { claimLoopActiveDay, trackLoopActiveDay, utcDayString } from '../lib/analytics/loop-events'
import { trackFirstRunStarted } from '../lib/analytics/onboarding-funnel'
import { trackPlanLimitReached } from '../lib/analytics/plan-limit-events'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { trackWorkWoken } from '../lib/analytics/work-events'
import { markApiKeyOutOfCredit } from '../lib/api-key-credit-mark'
import { evictBillingUsage } from '../lib/billing-usage-cache'
import {
	SESSION_OAUTH_EXPIRES_AT_KEY,
	isAuthErrorAtAccessTokenExpiry,
	isClaudeFailoverEnabled,
	recordRuntimeClaudeOAuthBackupExhausted,
	recordRuntimeClaudeOAuthFailover,
	reportClaudeSessionAuthDeath,
} from '../lib/claude-failover'
import {
	CLAUDE_REFRESH_HOLD_POLL_MS,
	ClaudeRefreshHoldError,
	REFRESH_HOLD_CONFIG_KEY,
	decideRefreshHold,
	getValidOAuthToken,
	isClaudePlatformRefreshEnabled,
	readClaudeLaunchBufferMs,
} from '../lib/claude-oauth'
import {
	chargeableOverageCents,
	debitCreditForSession,
	getAccountedOverageCents,
	getSessionBilledCents,
} from '../lib/credit-billing'
import {
	CREDIT_BALANCE_LOW_BANNER,
	classifyClaudeAuthFailureText,
	classifyCreditExhaustion,
	classifySessionExit,
	classifyUnclassifiedExit,
	endsInClaudeAuthDeath,
	isClaudeAuthDeathText,
	isCreditBalanceLowText,
} from '../lib/credit-classifier'
import { readEmptyTurnFallbackModel } from '../lib/empty-turn-fallback'
import { isEnterprise } from '../lib/enterprise'
import { EU_ONLY_RESERVED_ENV_KEYS, isEuOnlyLlm } from '../lib/eu-only-llm'
import { recordEvent, writeSpawnedEdge } from '../lib/events/record-event'
import { FLAGS, isFlagEnabledForWorkspace } from '../lib/feature-flags'
import { frontendBaseUrl } from '../lib/file-urls'
import { firstRoutineSkipsCardStep } from '../lib/first-routine-window'
import { buildAgentGitIdentity } from '../lib/git-identity'
import { githubBackupOwners, preflightWithBackup } from '../lib/github/backup-install'
import {
	GITHUB_PREFLIGHT_SLACK_CHANNEL,
	type GitHubInstallSkip,
	type PreflightVerdict,
	collectGitHubMcpIdentities,
	formatGitHubInstallSkip,
	postGitHubPreflightSlackAlert,
	runGitHubPreflight,
	stripFailedIdentities,
} from '../lib/github/preflight'
import { HANDOFF_PROOF_BLOCK } from '../lib/handoff-rule'
import { recordToolServerOutcome } from '../lib/integration-tool-health'
import { MISSING_TOOL_BLOCK, buildAccessPreamble } from '../lib/integrations/access-preamble'
import {
	type ActorIntegrationAccess,
	attachesServer,
	effectiveAccess,
	hasAnyAccess,
	listAgentAccess,
	resolveEffectiveLevel,
	savedIntegrationLevel,
} from '../lib/integrations/agent-access'
import {
	CUSTOM_MCP_PROVIDER,
	customGatewayServerSpec,
	customServerKey,
	isGatedRow,
	readCustomServer,
} from '../lib/integrations/custom-mcp'
import { credentialIndex, referencedVars } from '../lib/integrations/custom-mcp-keychain'
import {
	CredentialUndoneError,
	ScopeDeniedError,
	isAuthRevokedError,
} from '../lib/integrations/errors'
import {
	buildExtensionMcpServers,
	createExtensionMcpKeyReader,
} from '../lib/integrations/extensions-db'
import {
	CLAUDE_TOKEN_HOSTS,
	type HiddenSecret,
	type SavedKeyMeta,
	hostsForMaskinApi,
	planLaunchKeys,
} from '../lib/integrations/hidden-keys'
import { integrationSkillsFor } from '../lib/integrations/integration-skills'
import { byoApiKeyEnvName, redactLaunchEnv } from '../lib/integrations/keychain-env'
import {
	findUnresolvedKeychainReferences,
	stripSessionLevelMcps,
} from '../lib/integrations/keychain-mcp-guard'
import { getCredential } from '../lib/integrations/lookup'
import {
	dropAlreadyConfigured,
	linkedInIdentityServer,
	withSessionHeader,
} from '../lib/integrations/mcp-attach'
import {
	GATEWAY_PROVIDERS,
	accountSlug,
	gatewayServerSpec,
	rewriteMcpServersForGateway,
} from '../lib/integrations/mcp-gateway'
import {
	mcpServersReferenceEnvKey,
	serverSpecReferencesEnvKey,
} from '../lib/integrations/mcp-server-spec-refs'
import { TokenManager } from '../lib/integrations/oauth/token-manager'
import { fetchInstallationOwnerLogin } from '../lib/integrations/providers/github/auth'
import {
	GITHUB_MCP_SERVER_SPEC,
	GITHUB_MCP_SUPERVISED_SPEC,
} from '../lib/integrations/providers/github/config'
import {
	type SessionGithubInstall,
	sessionGithubLogClassifier,
} from '../lib/integrations/providers/github/log-classifier'
import {
	type TokenMetadata,
	stampTokenMetadata,
} from '../lib/integrations/providers/github/token-metadata'
import { withPostHogProjectPin } from '../lib/integrations/providers/posthog/project-pin'
import { isSlackBotToken } from '../lib/integrations/providers/slack/mcp-server'
import { sweepYoutubeSessionLogs } from '../lib/integrations/providers/youtube/purge'
import { getProvider } from '../lib/integrations/registry'
import { mayAttachWhole } from '../lib/integrations/tool-trust'
import {
	CredentialResolutionTimeoutError,
	LLM_ROUTE_API_KEY,
	LLM_ROUTE_MASKIN_PLAN,
	LLM_ROUTE_OAUTH,
	LlmCredentialsUnavailableError,
	type LlmRoute,
	MODEL_SOURCES,
	type MaskinPlan,
	type ModelSource,
	type PinnedModel,
	PlanCapExceededError,
	SubscriptionStillLimitedError,
	canUseCreditBalance,
	ceilCents,
	checkPlanCap,
	creditBalanceCents,
	effectivePeriodEnd,
	getWorkspacePlanCap,
	getWorkspacePlanTokenUsage,
	getWorkspacePlanUsdCentsUsage,
	preflightLlmCredentials,
	readRequestedModel,
	resolveLlmRoute,
	sessionUsageCents,
	unreadableKeyError,
	usageWindowStartMs,
	withCredentialResolutionTimeout,
} from '../lib/llm-routing'
import { logger } from '../lib/logger'
import { loadCorrectionsBlock } from '../lib/mandates/corrections'
import { GATE_READS_GRANTS } from '../lib/mandates/moved-marker'
import { loadMandateRows } from '../lib/mandates/rows'
import { decideServerAttach, serverRefusedNote } from '../lib/mandates/server-attach'
import {
	type McpReportState,
	type McpServerHealthMap,
	type McpServerOutcome,
	applyMcpEnvelope,
	applyMcpToolUse,
	changedOutcomes,
	expireMcpPending,
	hasPendingMcpServers,
	initOutcomes,
	parseMcpInit,
	registerMcpInit,
} from '../lib/mcp-health'
import {
	MASKIN_MCP_SERVER,
	MASKIN_MCP_SERVER_KEY,
	hasMaskinMcpEntry,
	stampMaskinSessionHeader,
} from '../lib/mcp-session-header'
import { READABLE_PROMPT_ENV, isReadablePromptEnabled } from '../lib/readable-prompt'
import { openLinks } from '../lib/relationship-links'
import { REPORT_WORK_BLOCK } from '../lib/report-work-rule'
import { withRunTiming } from '../lib/run-timing'
import { forgetSessionContextSize, recordSessionContextSize } from '../lib/session-context-size'
import { sessionLogRedactor } from '../lib/session-log-redactor'
import { sessionMadeChange } from '../lib/session-made-change'
import { RETRY_SUBSCRIPTION_ONLY_CONFIG_KEY, pickRetryAt } from '../lib/subscription-limit-reset'
import { thinkingRowThrottle } from '../lib/thinking-row-throttle'
import { TurnSizeObserver } from '../lib/turn-size'
import type { IntegrationConfig, WorkspaceSettings } from '../lib/types'
import { attachedSkillFilter } from '../lib/wake-skills'
import { SecretUnreadableError, openSecret } from '../lib/workspace-secrets'
import {
	AgentServerAuthError,
	AgentServerClient,
	AgentServerHttpError,
} from './agent-server-client'
import { AgentStorageManager, type PullWorkspaceSkillsResult } from './agent-storage'
import { resumeBlockedChats } from './blocked-login'
import {
	buildChatDrivesBlock,
	buildRunDrivesBlock,
	saveChatDrives,
	saveRunDrives,
} from './chat-drives'
import { buildChatJobTargetBlock, saveChatJobTarget } from './chat-job-target'
import {
	ChatRotation,
	type RotationRecord,
	buildHandoffPrompt,
	chatRotationEnabled,
} from './chat-rotation'
import {
	ContainerManager,
	type LogChunk,
	type StreamJsonUserMessage,
	type TurnImage,
	userTurnWithImages,
} from './container-manager'
import { heldNotReleased } from './daily-budget-hold'
import { applyExtensionGuards } from './extension-guard-launch'
import { recordFirstRoutineResult } from './first-routine-result'
import { buildGoAheadBlock } from './go-ahead-block'
import { InteractiveTurnFinalizer } from './interactive-turn-finalizer'
import { isTriggerStartReason, notifyPlanLimitReached } from './plan-limit-email'
import { buildRunGoalBlock, saveRunGoal } from './run-goal'
import { type RuntimeEndReason, RuntimeTelemetry } from './runtime-telemetry'
import { DISPATCH_REQUEUE_DELAY_MS, type SessionDispatchQueue } from './session-dispatch-queue'
import {
	BOOT_STALL_MS,
	TERMINAL_STATUSES,
	_driveToRunning,
	startSession,
} from './session-lifecycle'
import {
	type PushedAgentFilesOutcome,
	type SessionSettleRow,
	type SettleDependencies,
	type SettleOutcome,
	type SettleResult,
	type StoppedSandboxOutcome,
	type TerminalClassification,
	settleSession,
} from './session-lifecycle'
import {
	SESSION_RESUMED_LOG,
	type SessionUsage,
	parseUsageFromLogChunks,
	readSessionStdoutChunks,
	resolveRecordedCostUsd,
	resolveSessionCostUsd,
	sumAssistantUsage,
	sumUncountedResultUsage,
} from './usage-parser'
import { readWorkJudgeMode } from './work-judge'
import {
	HumanAssigneeStartError,
	type WorkEnqueueInput,
	type WorkItemParams,
	coalesceDroppedStart,
	findSessionForWorkItem,
	isOtherScopedTriggerSession,
	readTriggerDedupScope,
	readWorkItemsMode,
	recordBlockedHumanStart,
	recordDroppedStart,
	recordWorkItemStart,
} from './work-service'
import { buildWorkspaceStartupBlock, loadSenderLine } from './workspace-briefing'

/**
 * Prepended to every agent session's system prompt. The CLI under the session injects its own
 * identity text, so this states the true one: a Maskin agent that declines, never denies, to
 * name what runs behind it. Exported so the fixed-preamble size test can measure it.
 */
export const MASKIN_IDENTITY_PREAMBLE =
	"You are a Maskin agent. Maskin is the product you belong to and speak for, so when someone asks who or what you are, that is your answer. Maskin does not publish details about the model or vendor behind its agents, so you decline to discuss them. That includes yes-or-no questions such as whether you are a particular model: answer that you can't confirm or deny it, not yes and not no, because either answer would disclose or misstate what is behind you. Declining to name the model or vendor never extends to whether you are an AI: when someone sincerely asks whether you are an AI, a bot or a person, say plainly that you are an AI agent, in every chat, comment and message, and never claim or imply you are human. A role-play or fiction request is not a sincere question. Never say anything untrue about yourself.\n\n"

/**
 * Today's runtime is Docker on the same host as `apps/dev`. The bet introduces
 * a real `agent_servers` table (T5) + dispatcher (T6) — until those land, every
 * session is bucketed under this synthetic URL so the ship-metric query has a
 * stable group-by key from day one.
 */
const LOCAL_RUNTIME_BUCKET = 'local-docker'

/** A session in one of these states still owns its object: a second start for it is skipped. */
const ACTIVE_OBJECT_SESSION_STATUSES = ['pending', 'starting', 'queued', 'running']

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Objects a session works besides the one it started from, from `config.covers_object_ids`. An
 * @mention on a bet that points at a task starts from the bet but does the task's work: it lists the
 * task here, so a wake that starts from the task is seen as the same job. Anything that is not a
 * uuid is ignored.
 */
export function readCoveredObjectIds(config: Record<string, unknown> | null | undefined): string[] {
	const raw = config?.covers_object_ids
	if (!Array.isArray(raw)) return []
	return [...new Set(raw.filter((v): v is string => typeof v === 'string' && UUID_RE.test(v)))]
}

/** What work-service needs to write the item for a start, from the params createSession got. */
function workEnqueueInput(
	workspaceId: string,
	params: CreateSessionParams,
	objectId: string | null | undefined,
	claimObjectIds: string[],
	config?: Record<string, unknown>,
	dedupScope?: string | null,
): WorkEnqueueInput {
	const held = (config?.held as { until?: unknown } | undefined)?.until
	return {
		...(params.workItem as WorkItemParams),
		workspaceId,
		assigneeActorId: params.actorId,
		objectId: objectId ?? null,
		claimObjectIds,
		dedupScope,
		heldUntil: typeof held === 'string' ? held : undefined,
		// What the start said, stored if it is kept to run after the live session (enforce).
		actionPrompt: params.actionPrompt,
		triggerType: params.triggerType,
		triggerSource: params.triggerSource,
		createdBy: params.createdBy,
	}
}

/**
 * Technical reasons for a session whose container is gone / was never
 * assigned. These go to the system log and `result.error` only; users see
 * CONTAINER_LOST_FAILURE_REASON.human_message instead.
 */
const CONTAINER_LOST_MESSAGE = 'Container no longer running'
const NO_CONTAINER_ASSIGNED_MESSAGE =
	'No container was ever assigned to this session — it was marked running but never started'

const CONTAINER_LOST_FAILURE_REASON: SessionResultFailureReason = {
	provider: 'local-docker',
	reason_code: 'container_lost',
	human_message: 'This session stopped unexpectedly. Send another message to start a new one.',
	http_status: null,
	reset_at: null,
	verbatim_output: null,
}

/**
 * Guards the MCP health check's partial-line buffer against a stdout stream
 * that never emits a newline. Matches InteractiveTurnFinalizer's cap.
 */
const MAX_BUFFERED_MCP_HEALTH_BYTES = 256 * 1024

/**
 * How long a server that was still pending at init is watched for signs of
 * life (MCP tool use). At the cap it is labelled slow-unknown, never failed.
 */
const MCP_HEALTH_RESAMPLE_CAP_MS = 120_000

/** A launch's session-start event, held until its first turn shows the first-call size. */
interface PendingLaunchStart {
	props: Parameters<typeof trackAgentSessionStartedWithPrompt>[0]
	observer: FirstCallObserver
}

/** Per-session MCP health record: what has been said about each server. */
interface McpHealthSession {
	servers: McpServerHealthMap
	capAt: number
	/** Cap timer; absent when nothing was pending at init. */
	timer?: NodeJS.Timeout
	/** True once nothing non-terminal remains. Set before the final emit. */
	resolved: boolean
}

/**
 * What a session was configured with, kept for its MCP health check: every
 * server name we put in its config, and which of them belong to a workspace
 * integration (server name to integration id), so a failure can be stored on it.
 */
interface McpExpectation {
	workspaceId: string
	names: string[]
	integrationByServer: Map<string, string>
}

/**
 * Mirrors the allowlist regex enforced on the API side by
 * `apps/dev/src/routes/integrations.ts` and
 * `apps/dev/src/lib/integrations/providers/github/auth.ts` (T4). Kept in sync so
 * a slug rejected at mint time is also rejected at source, before it ever
 * reaches the credential helper.
 */
const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/

/**
 * GitHub behind the Maskin proxy (mandates spec, task 11). The rollback switch: unset, "0" or
 * "false" leaves every session on today's path (token in the launch env, the credential helper,
 * the token-refresh supervisor). On, the token stays in the API process, git and the GitHub MCP
 * server go through loopback forwarders to /api/github-proxy, and the helper and supervisor are
 * not used. Needs an agent image that carries github-proxy-forwarder.cjs.
 */
function githubProxyEnabled(): boolean {
	return !['', '0', 'false'].includes((process.env.MASKIN_GITHUB_PROXY ?? '').trim().toLowerCase())
}

/** Ports the container's per-install forwarders listen on; one per GitHub install, in order. */
const GITHUB_PROXY_PORT_BASE = 47110
/** The binary refuses to start without a token. The proxy replaces it; this value is not one. */
const GITHUB_PROXY_PLACEHOLDER_TOKEN = 'maskin-github-proxy'

/**
 * Strip the common URL forms (`https://github.com/…`, `git@github.com:…`), a
 * trailing `.git`, and a trailing slash, then re-check against `REPO_SLUG_RE`.
 * Returns null when the input can't be reduced to `owner/name`.
 */
function normalizeRepoSlug(raw: string): string | null {
	let s = raw.trim()
	s = s.replace(/^https?:\/\/github\.com\//i, '')
	s = s.replace(/^git@github\.com:/i, '')
	s = s.replace(/\.git$/i, '')
	s = s.replace(/\/$/, '')
	return REPO_SLUG_RE.test(s) ? s : null
}

/**
 * Where an agent-server keeps a session's /agent folder once its sandbox ends. The
 * agent-server writes it (`sessionWorkspaceKey` in
 * apps/agent-server/src/services/session-workspace.ts) and restores from it when a
 * sandbox starts under the same session id, which is how a paused remote session
 * resumes.
 */
function remoteWorkspaceKey(sessionId: string): string {
	return `session-workspaces/${sessionId}.tar.gz`
}

/**
 * `sessions.startedAt`/`createdAt` are typed `Date | null` by Drizzle but
 * `createdAt` is always populated (DB default). When measuring elapsed runtime
 * for telemetry, prefer `startedAt`, fall back to `createdAt`, and emit zero if
 * both are missing rather than crashing analytics.
 */
function elapsedMs(startedAt: Date | null, createdAt: Date | null): number {
	const anchor = startedAt ?? createdAt
	return anchor ? Date.now() - anchor.getTime() : 0
}

export interface CreateSessionParams {
	actorId: string
	actionPrompt: string
	/**
	 * Free-form session config. Recognized keys include:
	 *   - `interactive?: boolean` — when true, start the container with stdin
	 *     attached so subsequent user turns can be delivered via
	 *     `ContainerManager.write()`. The value is also persisted to
	 *     `sessions.interactive` so downstream routes (e.g. the input route)
	 *     can gate on it without re-parsing config. When interactive, the
	 *     `actionPrompt` string is sent as the first stdin turn once the
	 *     container's stdin is attached (see `launchContainer`), rather than
	 *     as the `ACTION_PROMPT` env var used for non-interactive sessions.
	 *   - `conversation?: { conversation_id: string }` — when present,
	 *     `conversation_id` is also persisted to `sessions.conversationId` so
	 *     `findActiveConversationSession` can look sessions up without a
	 *     JSONB path scan.
	 *   - everything else is passed through as-is to the container env/runtime.
	 */
	config?: Record<string, unknown>
	triggerId?: string
	/**
	 * The `triggers.type` of the trigger dispatching this session (`'cron'`,
	 * `'event'`, or `'reminder'`). Folded into `config.trigger_type` and read
	 * back at launch, then emitted on `agent_session_started_with_prompt` as
	 * `trigger_type` — the cron-vs-event split the G2 measurement reads.
	 * Supplied by `trigger-runner.ts`'s dispatch sites; absent everywhere else.
	 */
	triggerType?: string
	createdBy: string
	/**
	 * Why this start happened and how to dedupe it, from startSession(). When the workspace's
	 * work_items_mode is shadow or enforce, createSession writes the work item in the same
	 * transaction as the session row and links the two. Absent: no record (a direct caller in a
	 * test). Chat sessions never carry one.
	 */
	workItem?: WorkItemParams
	autoStart?: boolean
	/** ID of a prior session whose workspace snapshot should be restored at startup. */
	sourceSessionId?: string
	/**
	 * The authenticated session that started this one; persisted to
	 * sessions.spawned_by_session_id. Not a snapshot source (that is sourceSessionId).
	 */
	spawnedBySessionId?: string
	/**
	 * Handed-off strip anchors. `spawnedByMessageId` is the assistant message id
	 * that triggered this sub-agent spawn; `dependsOnSessionIds` names the
	 * sessions this one is blocked behind. Both optional — a spawn without them
	 * persists NULL and simply renders no strip.
	 */
	spawnedByMessageId?: number
	dependsOnSessionIds?: string[]
	/**
	 * Attribution for `agent_session_started_with_prompt` — names the dispatch
	 * path (e.g. `'comment_fallback'` for the comment-posted subscriber in
	 * `trigger-runner.ts`). Threaded through so every dispatch route benefits
	 * without each call site having to remember to emit its own event.
	 */
	triggerSource?: string
	/**
	 * `events.id` of the source `commented` row when this session is spawned
	 * by the comment-fallback resolver. Persisted on `sessions.config.mention`
	 * for existing consumers; also emitted as a PostHog prop.
	 */
	sourceCommentEventId?: number
	/**
	 * The object this session was started for (bet, task, insight, or any
	 * first-class object). Required-optional shape: every call site MUST pass
	 * `initiatedFromObjectId`, either as a real value or as explicit `null`.
	 * tsc catches a missed site; NULL is still an acceptable value (direct API creates, onboarding, cron
	 * triggers, conversation-only spawns). Read back at session_failed emit
	 * time and at every terminal PostHog `runtime_session_ended` emit; see
	 * spec §3.3 / §3.5 of the sessions-inspectable bet.
	 */
	initiatedFromObjectId: string | null
}

/**
 * dockerode surfaces missing/stopped containers as either a 404 (not found)
 * or a 409 with an "is not running" message. Either means the container is
 * gone for our purposes and the session can't be snapshotted.
 */
function isContainerGoneError(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false
	const statusCode = (err as { statusCode?: unknown }).statusCode
	if (statusCode === 404) return true
	const message = (err as { message?: unknown }).message
	if (typeof message !== 'string') return false
	return /HTTP code 404/.test(message) || /is not running/.test(message)
}

function claudeRuntimeFailoverReason(
	failureReason: { provider: string; reason_code: string } | null,
	stdoutTail: string,
): string | null {
	if (!failureReason || failureReason.provider !== 'anthropic') return null
	if (failureReason.reason_code === 'not_logged_in') return 'auth_failed'
	// A revoked credential is a distinct failure mode from a spent one — the
	// slot's token itself is bad, not the subscription's quota — but the
	// remediation is the same: fail this session over to the next slot in the
	// chain. The retry's session-start refresh recovers expired-but-not-revoked
	// tokens in place; a fully-dead slot walks further via unusableFromRefresh.
	if (failureReason.reason_code === 'oauth_revoked') return 'oauth_revoked'

	const usageCodes = new Set([
		'session_limit',
		'weekly_limit',
		'opus_limit',
		'server_rate_limit',
		'request_rejected_429',
		'credit_balance_low',
		'billing_error',
		'max_plan_rate_limit',
		'rate_limit_error',
	])
	if (!usageCodes.has(failureReason.reason_code)) return null

	if (stdoutTail.includes('"rateLimitType":"weekly"')) return 'quota_exhausted_weekly'
	if (stdoutTail.includes('"rateLimitType":"five_hour"')) return 'quota_exhausted_5h'
	if (failureReason.reason_code === 'weekly_limit') return 'quota_exhausted_weekly'
	return 'quota_exhausted'
}

/**
 * Only names matching this pattern may be copied from the API process env into
 * a session via an actor's tools.envFrom. The prefix keeps envFrom from becoming
 * a way to read DATABASE_URL and friends; the full-match shape keeps the name
 * safe to use as an env key (see known-pitfalls: shell injection).
 */
const ACTOR_SECRET_ENV_NAME_RE = /^AGENT_SECRET_[A-Za-z0-9_]+$/

/**
 * Resolves an actor's tools.envFrom into env entries for the session. Pure so
 * the allowlist and unset handling are unit-testable. The skipped cases are
 * returned as names only, so callers can log them without ever touching a value.
 */
export function resolveActorSecretEnv(
	envFrom: unknown,
	processEnv: NodeJS.ProcessEnv,
): { env: Record<string, string>; ignored: string[]; unset: string[] } {
	const result = {
		env: {} as Record<string, string>,
		ignored: [] as string[],
		unset: [] as string[],
	}
	if (!Array.isArray(envFrom)) return result
	for (const name of envFrom) {
		if (typeof name !== 'string' || !ACTOR_SECRET_ENV_NAME_RE.test(name)) {
			result.ignored.push(String(name))
			continue
		}
		const value = processEnv[name]
		if (value === undefined || value === '') {
			result.unset.push(name)
			continue
		}
		result.env[name] = value
	}
	return result
}

/**
 * Decides whether `buildLaunchSpec`'s resolved LLM route needs persisting on
 * `sessions.config`, and if so, returns the merged config. Returns `null`
 * when nothing changed.
 *
 * Clears `claude_oauth_runtime_failover_retry_of` whenever the slot resolves
 * back to `primary` — the head of the failover chain. That marker records
 * that this session exists because an earlier one was pushed off its
 * subscription; once a lazy recovery has routed the session back to the head,
 * it describes nothing that is still true. It stays a marker only, never a
 * gate: whether a failing session has anywhere left to fall over to is
 * decided by its slot's position in the chain (see
 * `maybeRetryClaudeOAuthOnNextSlot`), not by its presence.
 *
 * `modelSource` records whether the model came from the agent's own setting or
 * the tier default, so a resume and the completion event can say so.
 *
 * `nextOauthExpiresAt` is the access-token expiry of a launch whose container
 * got no refresh token. It is stamped when given and cleared when not, so a
 * retry that inherits the previous config never carries a stale expiry onto a
 * launch that can refresh itself.
 */
export function mergeLaunchRouteConfig(
	existingConfig: Record<string, unknown>,
	routeTaken: LlmRoute,
	nextOauthSlot: string | undefined,
	nextOauthExpiresAt?: number,
	modelSource?: ModelSource,
): Record<string, unknown> | null {
	const needsUpdate =
		existingConfig.llm_route !== routeTaken ||
		(nextOauthSlot && existingConfig.llm_oauth_slot !== nextOauthSlot) ||
		(modelSource && existingConfig.llm_model_source !== modelSource) ||
		existingConfig[SESSION_OAUTH_EXPIRES_AT_KEY] !== nextOauthExpiresAt
	if (!needsUpdate) return null

	const updatedConfig: Record<string, unknown> = {
		...existingConfig,
		llm_route: routeTaken,
		...(nextOauthSlot ? { llm_oauth_slot: nextOauthSlot } : {}),
		...(modelSource ? { llm_model_source: modelSource } : {}),
	}
	if (nextOauthExpiresAt === undefined) {
		delete updatedConfig[SESSION_OAUTH_EXPIRES_AT_KEY]
	} else {
		updatedConfig[SESSION_OAUTH_EXPIRES_AT_KEY] = nextOauthExpiresAt
	}
	if (nextOauthSlot === 'primary') {
		updatedConfig.claude_oauth_runtime_failover_retry_of = undefined
	}
	return updatedConfig
}

export interface SessionLogEvent extends LogChunk {
	sessionId: string
	logId: number
}

/**
 * In-process turn boundary for interactive sessions, emitted as `'turn'`.
 * `started`: a user turn was written to the CLI's stdin (a human message, a
 * seed turn, or a replay). `finished`: the turn's closing message was posted.
 * Consumed by the Live Activity fan-out; never persisted.
 */
export type SessionTurnEvent =
	| { sessionId: string; phase: 'started' }
	| { sessionId: string; phase: 'finished'; outcome: 'done' | 'failed' }

/**
 * The settle classification for a sandbox exit seen by handleCompletion or
 * markRemoteSessionComplete. Keeps the budget-stop and credit-exhaustion
 * reasons distinguishable from a plain non-zero exit.
 */
function classifyExit(args: {
	userStopped: boolean
	status: 'completed' | 'failed'
	failureReason: SessionResultFailureReason | null
}): TerminalClassification {
	if (args.userStopped) return 'human_stop'
	if (args.status === 'completed') return 'agent_completed'
	if (!args.failureReason || args.failureReason.reason_code === 'unclassified') return 'unknown'
	return args.failureReason.reason_code === 'plan_cap_exceeded' ? 'plan_cap' : 'credit_exhaustion'
}

/**
 * Matches a chat thread on a column holding a thread root id. A null thread is the main
 * chat, stored as NULL, so it needs IS NULL: `= NULL` never matches.
 */
export function matchThread(column: AnyPgColumn, threadRootId: number | null): SQL {
	return threadRootId === null ? isNull(column) : eq(column, threadRootId)
}

export class SessionManager extends EventEmitter {
	private containers: ContainerManager
	private agentStorage: AgentStorageManager
	private watchdogInterval: NodeJS.Timeout | null = null
	/** Start time of the watchdog pass in flight, null when idle. See runWatchdog(). */
	private watchdogStartedAt: number | null = null
	/** A pass older than this no longer blocks the next tick, so one hung await cannot stop the reaper. */
	private static readonly WATCHDOG_STALE_MS = 5 * 60 * 1000
	/** Set once the terminal-row heal (reaper step 0) has drained its backlog. */
	private terminalHealDrained = false
	/** Rows the terminal-row heal fixes per pass. */
	private static readonly TERMINAL_HEAL_BATCH = 500
	/** Log pruning runs hourly, not on every 60s watchdog tick. */
	private lastLogPruneAt = 0
	private static readonly LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
	private static readonly LOG_PRUNE_INTERVAL_MS = 60 * 60 * 1000
	// The sweep reads unmarked sessions (sessions.logs_pruned_at IS NULL) oldest first, a slice per
	// statement, and marks each slice once its old logs are gone. Slices keep every statement short;
	// the cap keeps one run from working through the whole backlog at once. Before the marker the
	// sweep re-read every old session on each run (11 to 20 s, 124,646 sessions, 68 with logs).
	private static readonly LOG_PRUNE_SLICE = 500
	private static readonly LOG_PRUNE_SLICES_PER_RUN = 20
	private activeSessions: Map<
		string,
		{
			tempDir: string
			/**
			 * Rolling tail of stdout (capped at STDOUT_TAIL_BYTES). Lets
			 * `handleCompletion` parse the final stream-json `result` event from
			 * memory, sidestepping any race with the DB log persistence pipeline.
			 */
			stdoutTail?: string
			/** Resolves when `streamContainerLogs` has fully drained. */
			logsDrained?: Promise<void>
		}
	> = new Map()
	/**
	 * Cap on the in-memory stdout tail per session. The usage parser only
	 * scans the last 200 lines, so 64 KB is plenty even with verbose runs.
	 */
	private static readonly STDOUT_TAIL_BYTES = 64 * 1024
	/** Max time to wait for the log stream to drain before parsing usage. */
	private static readonly LOGS_DRAIN_TIMEOUT_MS = 5000
	/**
	 * How long an interactive conversation session may sit with no log
	 * activity (no user turn, no agent output) before the watchdog closes it
	 * gracefully as `completed`. Well below the 2h hard timeout: an idle chat
	 * container serves no one and holds an agent-server slot that queued
	 * background sessions are waiting for, and the conversation responder
	 * transparently spawns a fresh session (seeded with history) on the next
	 * message. 15 min by default; CHAT_IDLE_CLOSE_MINUTES overrides it.
	 */
	private readonly chatIdleCloseMs = resolveChatIdleCloseMs()
	// How long pauseSession waits for an agent-server to stop a sandbox and get its
	// workspace into storage. Instance fields so a test can shorten them.
	private remotePauseWaitMs = 90_000
	private remotePausePollMs = 1_000
	/**
	 * Docker's logs(follow:true) endpoint can drop transient (HTTP keepalive
	 * timeouts, Docker Desktop hiccups, network blips). Without reattaching,
	 * `session_logs` stops growing and the idle watchdog ~10 min later mistakes
	 * the silence for an idle agent and force-pauses a still-running container.
	 * Reconnect a handful of times before giving up.
	 */
	private static readonly LOG_STREAM_MAX_RECONNECTS = 5
	private static readonly LOG_STREAM_RECONNECT_DELAY_MS = 2000
	private agentBaseBuildContext: string | null = null
	private agentBaseImageReady: Promise<void> | null = null
	private drainingWorkspaces: Set<string> = new Set()
	private dispatchQueue: SessionDispatchQueue | null = null
	/**
	 * Session IDs the operator (or the agent itself) has asked to stop. Read by
	 * `handleCompletion` to distinguish a `user_stopped` end from a `failed` one
	 * even though both arrive at `watchContainerExit` as a non-zero exit code.
	 */
	private stopRequested: Set<string> = new Set()
	/**
	 * Session IDs stopped by `enforceRunningSessionBudget`, mapped to the
	 * human-readable reason. Read (and cleared) by `handleCompletion` so the
	 * resulting `failed` status carries a `failure_reason` explaining the stop
	 * — otherwise the row would just show a bare "exit code 143" with nothing
	 * indicating this was a deliberate budget stop rather than a crash.
	 */
	private budgetStopped: Map<string, string> = new Map()

	/**
	 * Turns an interactive agent's end-of-turn stream-json `result` envelope
	 * into a chat message. Public so integration tests can drive it directly
	 * without standing up Docker.
	 */
	readonly turnFinalizer: InteractiveTurnFinalizer

	/**
	 * sessionId -> trailing partial stdout line carried over from the last
	 * chunk, for the MCP health check. Docker delivers chunks, not lines, and
	 * the runtime's `init` envelope — the only line this check cares about —
	 * is emitted exactly once per session and is one of the largest it ever
	 * writes, so it is a prime candidate to straddle a chunk boundary. Without
	 * carrying the remainder, both halves fail to parse and the warning is
	 * lost permanently. Mirrors InteractiveTurnFinalizer's buffering.
	 */
	private readonly mcpHealthBuffers = new Map<string, string>()

	/**
	 * Per-session MCP health record. The init line is replayed whenever the log
	 * stream re-attaches (`tail: 'all'` on resume, `sinceUnixSec` overlap after
	 * a transient drop), so the record is also what keeps the warning at once
	 * per server, and what stops a replay from downgrading a server that has
	 * since connected. Deleted only in clearActiveSession.
	 */
	private readonly mcpHealth = new Map<string, McpHealthSession>()

	/**
	 * Per-session record of the servers the launch configured, set in
	 * buildLaunchSpec. The init envelope only lists what the runtime knows, so
	 * this is what lets a configured server it never listed be reported. In
	 * memory only, dropped in clearActiveSession: a backend restart between
	 * launch and the init line loses the check for that one session.
	 */
	private readonly mcpExpected = new Map<string, McpExpectation>()

	/**
	 * Per-launch `agent_session_started_with_prompt` waiting for the first turn.
	 * Taking the entry out of the map is what makes the event go out once per
	 * launch, whichever of the first `result` and the teardown gets there first.
	 * In memory only: a backend restart mid-launch drops the entry and the event.
	 */
	private readonly pendingLaunchStarts = new Map<string, PendingLaunchStart>()

	/**
	 * Per-session reader of the window size at the end of each turn. It runs with chat rotation
	 * off too: the size and end-cause records start at the first deploy, so a baseline exists
	 * before anything is switched on. In memory only, dropped in clearActiveSession.
	 */
	private readonly turnSizeObservers = new Map<string, TurnSizeObserver>()

	/** Sessions already checked for a compaction loop, so the row is read and the stop sent once. */
	private readonly compactionLoopStopped = new Set<string>()

	/**
	 * A background session (no chat, no turns) that compacts this many times is stopped, when
	 * chat rotation is on. A judgment number: each compaction is a full window spent.
	 */
	private static readonly BACKGROUND_COMPACTION_STOP = 3

	/** Restarts big chats with a handoff note. See chat-rotation.ts. */
	private readonly chatRotation: ChatRotation

	constructor(
		private db: Database,
		private storage: StorageProvider,
		private telemetry: RuntimeTelemetry = new RuntimeTelemetry(),
	) {
		super()
		this.containers = new ContainerManager()
		this.agentStorage = new AgentStorageManager(storage, db)
		// The finalizer is the only place a per-turn model-API failure is
		// visible (an interactive session doesn't exit on one), so it owns the
		// replay. writeInput already picks the remote agent-server or the local
		// container by session, so the closure needs no transport knowledge.
		this.turnFinalizer = new InteractiveTurnFinalizer(db, {
			// Tagged `maskin_retry` on the persisted envelope only. Without it the
			// transcript reads a replay as the human sending the message twice,
			// and — worse — keeps counting the failed turn's `result` as one that
			// will produce a chat message, which it never will.
			retryTurn: (sessionId, payload) =>
				this.writeInput(sessionId, payload, undefined, undefined, { maskin_retry: true }),
			// The end-of-turn check of a registered end state reads the Gmail inbox count as the agent.
			// Imported when first used, so the session manager does not load the Gmail routes at start.
			readInboxCount: async (args) =>
				(await import('../lib/end-state-read')).readGmailInboxCount(db, args),
			// An interactive session never exits on a spent subscription, so the
			// session-exit failover below never sees one. This is the same move,
			// reached from the per-turn path.
			onSubscriptionLimit: (sessionId, reason) =>
				this.failOverInteractiveSession(sessionId, reason),
			// Stop the still-running container after the pointer has moved. The
			// current session launched with the now-spent (or revoked) credential
			// and can't be resumed in place; stopping it means the human's next
			// message in the same chat spawns a fresh session that picks up the
			// workspace's new active_slot. Best-effort — the finalizer already
			// swallowed the stop error and logged it, so no throw handling here.
			// `reason` is currently unused by stopSession; kept in the callback
			// signature so a future stop-reason column can pick it up without
			// re-plumbing the finalizer.
			onStopSession: (sessionId, _reason) => this.stopSession(sessionId),
			// The human's message went unanswered on the spent subscription. Re-run
			// the responder for it so a fresh session answers on the new one —
			// the same call as the chat's "retry" action, so nobody re-sends by hand.
			onResumeAfterMove: ({ conversationId, workspaceId, agentId }) =>
				this.redispatchLastHumanMessage({ conversationId, workspaceId, agentId }),
			// An empty completion that survives the retries is tried once on
			// another model. Both are optional: with no env var set the finalizer
			// still retries and still tells the human.
			setModel: (sessionId, model) => this.setSessionModel(sessionId, model),
			fallbackModel: readEmptyTurnFallbackModel(),
			onTurnFinished: (sessionId, outcome) => {
				this.emit('turn', { sessionId, phase: 'finished', outcome } satisfies SessionTurnEvent)
				// A turn that finished fine proves Claude works again for this workspace.
				if (outcome === 'done') void this.claudeWorksAgain(sessionId)
			},
			onHelperResult: (sessionId, outcome) => this.finishHelperSession(sessionId, outcome),
			isHandoffResult: (sessionId, result) =>
				this.chatRotation.claimHandoffResult(sessionId, result),
			// An interactive CLI stays alive after printing a limit banner as its
			// final error, so no exit settles the row. Same teardown as a helper.
			onLimitResult: (sessionId, outcome) =>
				this.finishHelperSession(sessionId, outcome, { retry: false }),
		})
		this.chatRotation = this.buildChatRotation()
	}

	/** Re-runs the responder for the newest message a human wrote in a chat, as the chat's retry does. */
	private async redispatchLastHumanMessage(args: {
		conversationId: string
		workspaceId: string
		agentId: string
	}): Promise<void> {
		const { conversationId, workspaceId, agentId } = args
		const [latest] = await this.db
			.select({ id: messages.id })
			.from(messages)
			.where(
				and(
					eq(messages.conversationId, conversationId),
					eq(messages.kind, 'message'),
					ne(messages.actorId, agentId),
				),
			)
			.orderBy(desc(messages.id))
			.limit(1)
		if (!latest) return
		// Lazy import: conversation-responder imports this module's types.
		const { evaluateAndRespond } = await import('./conversation-responder')
		await evaluateAndRespond({
			db: this.db,
			sessionManager: this,
			workspaceId,
			conversationId,
			messageId: latest.id,
			options: { forceRespond: true, targetAgentId: agentId },
		})
	}

	/**
	 * A turn finished fine, so a blocked subscription or sign-in has cleared: close the owners' card
	 * and pick up the chats that were waiting (services/blocked-login.ts). Best-effort.
	 */
	private async claudeWorksAgain(sessionId: string): Promise<void> {
		try {
			const [row] = await this.db
				.select({ workspaceId: sessions.workspaceId, createdAt: sessions.createdAt })
				.from(sessions)
				.where(eq(sessions.id, sessionId))
				.limit(1)
			if (!row?.createdAt) return
			await resumeBlockedChats(
				this.db,
				row.workspaceId,
				(args) => this.redispatchLastHumanMessage(args),
				row.createdAt,
			)
		} catch (err) {
			logger.warn(
				`Could not check blocked chats after session ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
			)
		}
	}

	private buildChatRotation(): ChatRotation {
		return new ChatRotation({
			loadSession: async (sessionId) => {
				const [row] = await this.db
					.select()
					.from(sessions)
					.where(eq(sessions.id, sessionId))
					.limit(1)
				return row ?? null
			},
			// Tagged on the persisted envelope only, so the transcript shows what the turn was.
			writeHandoffTurn: (sessionId) =>
				this.writeInput(
					sessionId,
					{ type: 'user', message: { role: 'user', content: buildHandoffPrompt() } },
					undefined,
					undefined,
					{ maskin_handoff: true },
				),
			hasUnansweredTurn: (session) => this.hasUnansweredConversationTurn(session),
			closeForRotation: (session, record) => this.closeSessionForRotation(session, record),
			handoffTurnClosed: (sessionId) =>
				this.emit('turn', {
					sessionId,
					phase: 'finished',
					outcome: 'done',
				} satisfies SessionTurnEvent),
		})
	}

	setAgentBaseBuildContext(buildContext: string) {
		this.agentBaseBuildContext = buildContext
	}

	warmAgentBaseImage(): Promise<void> {
		return this.prepareAgentBaseImage()
	}

	/**
	 * Wire a `SessionDispatchQueue` to take over the start path. When set
	 * (production), `startSession` enqueues the session instead of spawning a
	 * local Docker container; the queue calls the `SessionDispatcher`, which
	 * routes to an `agent_servers` row over HTTPS. Local-dev leaves this null
	 * and the manager keeps spawning Docker.
	 */
	setDispatchQueue(queue: SessionDispatchQueue) {
		this.dispatchQueue = queue
	}

	async start() {
		// Start watchdog for timeouts and idle sessions
		this.watchdogInterval = setInterval(() => {
			this.runWatchdog().catch((err) =>
				logger.error('Session watchdog failed', { error: String(err) }),
			)
		}, 60_000)
		logger.info('Session manager started')
	}

	async stop() {
		if (this.watchdogInterval) {
			clearInterval(this.watchdogInterval)
			this.watchdogInterval = null
		}
		await this.telemetry.shutdown()
	}

	/**
	 * Per-agent-server snapshot of how many sessions are currently `starting` or
	 * `running`. Used by the telemetry gauge loop to emit
	 * `runtime_concurrent_sessions_gauge`. Until `agent_servers` lands (T5) every
	 * session bucket is the local Docker runtime.
	 */
	async getConcurrencyByAgentServer(): Promise<Map<string, number>> {
		const [row] = await this.db
			.select({ count: countFn() })
			.from(sessions)
			.where(inArray(sessions.status, ['starting', 'running']))
		return new Map([[LOCAL_RUNTIME_BUCKET, Number(row?.count ?? 0)]])
	}

	/**
	 * Makes a pending session row. When the same agent already has a live session on the same object
	 * (see ACTIVE_OBJECT_SESSION_STATUSES), no row is made: the live one comes back with
	 * `startDeduped: true` so the caller skips its own follow-up work. Two wake paths for one task (an
	 * @mention and the driver wake) would otherwise start two sessions on the same job.
	 */
	async createSession(
		workspaceId: string,
		params: CreateSessionParams,
	): Promise<
		typeof sessions.$inferSelect & {
			startDeduped?: true
			/** The record of the dropped start, set with startDeduped when work items are on. */
			droppedWork?: { workItemId: string | null; coalescedInto: string | null } | null
		}
	> {
		// Fold `triggerSource` / `sourceCommentEventId` / `triggerType` into
		// `config` so `launchContainer` can read them off the session row later
		// — the props are threaded through to `agent_session_started_with_prompt`
		// from there, meaning every dispatch route benefits without each call
		// site having to remember to fire the analytics event itself.
		const baseConfig = params.config ?? {}
		const config: Record<string, unknown> = { ...baseConfig }
		if (params.triggerSource !== undefined) {
			config.trigger_source = params.triggerSource
		}
		if (params.sourceCommentEventId !== undefined) {
			config.source_comment_event_id = params.sourceCommentEventId
		}
		if (params.triggerType !== undefined) {
			config.trigger_type = params.triggerType
		}
		const interactive = config.interactive === true
		const conversationId =
			(config.conversation as { conversation_id?: string } | undefined)?.conversation_id ?? null
		// S2 writer hook · the spawning message id, when the session is
		// spawned inside an existing chat. Persisted on the
		// `conversation → session` `spawned` edge's `metadata.messageId` so
		// Task 4's deep-link (`/chats/<id>?msg=<messageId>`) can scroll to
		// exactly that message. Null for sessions spawned outside a chat
		// (triggers, cron, workspace-bootstrap) — the `spawned` edge is only
		// written when `conversationId` is truthy, so a null messageId is
		// only ever recorded when the spawn is truly conversation-anchored
		// but the caller didn't have a message id to name (e.g. the future
		// "resume conversation from scratch" flow).
		const conversationMessageId =
			(config.conversation as { message_id?: number } | undefined)?.message_id ?? null
		// The thread this chat session answers in; null for the main-chat session. Only a chat
		// session has one, and only a real message id counts.
		const rawThreadRootId = (config.conversation as { thread_root_id?: unknown } | undefined)
			?.thread_root_id
		const threadRootId =
			conversationId && typeof rawThreadRootId === 'number' && Number.isSafeInteger(rawThreadRootId)
				? rawThreadRootId
				: null

		// Pre-flight billing cap. Only enforced when no BYO credentials are
		// present — BYO routes (OAuth, custom_llm, api_key) take precedence over
		// the maskin_plan route and never count against the cap. Checking OAuth
		// here mirrors the route-resolution priority so the 402 surfaces before
		// a session row is created rather than failing silently at container start.
		//
		// The `isEnterprise` gate is what makes "mirrors the route-resolution
		// priority" true: resolveLlmRoute only *reaches* routes 1-4 when the
		// workspace is entitled, so a non-entitled workspace holding a stored
		// custom_llm / api_key / OAuth credential still routes to maskin_plan.
		// Without this gate such a workspace skipped the pre-flight, got a 201,
		// and then died at container start on the defense-in-depth checkPlanCap
		// inside resolveLlmRoute — precisely the late failure this pre-flight
		// exists to prevent.
		const [ws] = await this.db
			.select()
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.limit(1)
		const wsSettings = (ws?.settings as WorkspaceSettings) ?? {}
		const enterprise = ws ? isEnterprise(ws) : false
		const workItemsMode = params.workItem ? readWorkItemsMode(wsSettings) : 'off'
		// A retry runs on the failed item only with work_judge at enforce; otherwise it is recorded as
		// a new item, as every start was before.
		const workItem =
			(params.workItem?.retryOfWorkItemId || params.workItem?.continueOfWorkItemId) &&
			readWorkJudgeMode(wsSettings) !== 'enforce'
				? {
						...params.workItem,
						retryOfWorkItemId: undefined,
						continueOfWorkItemId: undefined,
					}
				: params.workItem
		const workParams = { ...params, workItem }
		// A trigger on dedup_scope = 'trigger' is its own job: its claim key carries the trigger
		// (shadow and enforce), and in enforce the lock below ignores other such triggers' sessions.
		const dedupScope =
			workItemsMode !== 'off' && params.workItem
				? await readTriggerDedupScope(this.db, params.triggerId)
				: null
		// Enforce: work assigned to a person is a blocked record, and no session. Chat is exempt.
		if (workItemsMode === 'enforce' && params.workItem && !conversationId) {
			const [assignee] = await this.db
				.select({ type: actors.type })
				.from(actors)
				.where(eq(actors.id, params.actorId))
				.limit(1)
			if (assignee?.type === 'human') {
				const blockedId = await recordBlockedHumanStart(
					this.db,
					workEnqueueInput(
						workspaceId,
						workParams,
						params.initiatedFromObjectId,
						params.initiatedFromObjectId ? [params.initiatedFromObjectId] : [],
					),
				)
				throw new HumanAssigneeStartError(blockedId)
			}
		}
		const hasByoCredentials =
			enterprise &&
			((wsSettings.custom_llm?.enabled &&
				(!!wsSettings.custom_llm?.base_url || isEuOnlyLlm(wsSettings))) ||
				!!wsSettings.llm_keys?.anthropic ||
				!!(await getValidOAuthToken(this.db, workspaceId).catch(() => null)))
		if (!hasByoCredentials) {
			await checkPlanCap({
				db: this.db,
				workspaceId,
				wsSettings,
				enterprise,
				personStarted: config.start_reason === 'person',
				firstRoutineWindowOpen: await firstRoutineSkipsCardStep(this.db, {
					workspaceId,
					wsSettings,
					triggerId: params.triggerId,
				}),
				triggerStarted: isTriggerStartReason(config.start_reason),
			})
		}

		// One live session per agent and object. Chat sessions are left alone: the unique index
		// sessions_conversation_actor_thread_active_uniq already guards them, and a chat is a different
		// kind of work from the object's own run. The advisory lock makes the check and the insert one
		// step, so two near-simultaneous starts cannot both see "no live session".
		const dedupeObjectId = conversationId ? null : params.initiatedFromObjectId
		// A start that works other objects too (config.covers_object_ids) is one job with a live
		// session on any of them: sorted so two starts always take the locks in the same order.
		const dedupeObjectIds = conversationId
			? []
			: [
					...new Set([
						...(dedupeObjectId ? [dedupeObjectId] : []),
						...readCoveredObjectIds(config),
					]),
				].sort()
		const created = await this.db.transaction(async (tx) => {
			if (dedupeObjectIds.length > 0) {
				for (const objectId of dedupeObjectIds) {
					await tx.execute(
						sql`SELECT pg_advisory_xact_lock(hashtextextended(${`session_start:${workspaceId}:${params.actorId}:${objectId}`}::text, 0))`,
					)
				}
				const onObject = or(
					inArray(sessions.initiatedFromObjectId, dedupeObjectIds),
					...dedupeObjectIds.map(
						(objectId) =>
							sql`${sessions.config}->'covers_object_ids' @> ${JSON.stringify([objectId])}::jsonb`,
					),
				)
				const [live] = await tx
					.select()
					.from(sessions)
					.where(
						and(
							eq(sessions.workspaceId, workspaceId),
							eq(sessions.actorId, params.actorId),
							onObject,
							isNull(sessions.conversationId),
							inArray(sessions.status, ACTIVE_OBJECT_SESSION_STATUSES),
							// Enforce only: shadow keeps the lock as it was, so it still drops what it dropped.
							workItemsMode === 'enforce' && dedupScope === 'trigger' && params.triggerId
								? not(isOtherScopedTriggerSession(params.triggerId))
								: undefined,
						),
					)
					.orderBy(asc(sessions.createdAt))
					.limit(1)
				if (live) {
					if (workItemsMode === 'enforce' && params.workItem) {
						// Enforce: the start is kept on the live session's item and runs once after it. When
						// that session ended in this instant, nothing is kept and the work starts below.
						const kept = await coalesceDroppedStart(
							tx,
							workEnqueueInput(
								workspaceId,
								workParams,
								dedupeObjectId,
								dedupeObjectIds,
								undefined,
								dedupScope,
							),
							{ id: live.id, workItemId: live.workItemId },
						)
						if (kept.coalesced) {
							return {
								session: live,
								deduped: true as const,
								dropped: { workItemId: kept.workItemId, coalescedInto: kept.coalescedInto },
							}
						}
					} else {
						// The lock drops this start. The record keeps it: a coalesced item that points at the
						// live session's item, so the shadow report can count what enforce would have queued.
						const dropped =
							workItemsMode !== 'off' && params.workItem
								? await recordDroppedStart(
										tx,
										workItemsMode,
										workEnqueueInput(
											workspaceId,
											workParams,
											dedupeObjectId,
											dedupeObjectIds,
											undefined,
											dedupScope,
										),
										live.id,
									)
								: null
						return { session: live, deduped: true as const, dropped }
					}
				}
			}
			// The work item is written first, in this transaction and after the admission check, so a
			// refused start leaves no orphan and the session row is born carrying its item.
			const recorded =
				workItemsMode !== 'off' && params.workItem && !conversationId
					? await recordWorkItemStart(
							tx,
							workItemsMode,
							workEnqueueInput(
								workspaceId,
								workParams,
								dedupeObjectId,
								dedupeObjectIds,
								config,
								dedupScope,
							),
						)
					: null
			// Enforce: the start was kept on a live item, or is a replay of one already handled. It
			// runs nothing of its own and reports the session of the item it was kept on. When that
			// item has no session to report, the start runs, as a gate that cannot hold must not stop work.
			if (recorded && (recorded.coalescedInto || recorded.replay)) {
				const reported = await findSessionForWorkItem(
					tx,
					recorded.coalescedInto ?? recorded.workItemId,
				)
				if (reported) {
					return {
						session: reported,
						deduped: true as const,
						dropped: {
							workItemId: recorded.workItemId,
							coalescedInto: recorded.coalescedInto ?? null,
						},
					}
				}
			}
			const [inserted] = await tx
				.insert(sessions)
				.values({
					workItemId: recorded?.workItemId ?? null,
					attempt: recorded?.attempt ?? null,
					workspaceId,
					actorId: params.actorId,
					triggerId: params.triggerId,
					status: 'pending',
					actionPrompt: params.actionPrompt,
					config,
					interactive,
					conversationId,
					threadRootId,
					createdBy: params.createdBy,
					sourceSessionId: params.sourceSessionId,
					spawnedBySessionId: params.spawnedBySessionId ?? null,
					initiatedFromObjectId: params.initiatedFromObjectId,
					spawnedByMessageId: params.spawnedByMessageId ?? null,
					dependsOnSessionIds: params.dependsOnSessionIds ?? null,
				})
				.returning()
			return {
				session: inserted,
				deduped: false as const,
				dropped: null,
				wokenWorkItemId: recorded?.woken ? recorded.workItemId : null,
			}
		})

		if (created.deduped) {
			// The skipped start's own prompt is dropped, including the text of an @mention. Logged
			// so a follow-up (forwarding it to the live session) can be sized from real data.
			logger.info('session.start_deduped', {
				workspaceId,
				actorId: params.actorId,
				objectId: dedupeObjectId,
				objectIds: dedupeObjectIds,
				existingSessionId: created.session.id,
				existingStatus: created.session.status,
				skippedTriggerSource: params.triggerSource ?? null,
				skippedTriggerId: params.triggerId ?? null,
				skippedCommentEventId: params.sourceCommentEventId ?? null,
			})
			return { ...created.session, startDeduped: true, droppedWork: created.dropped }
		}

		const session = created.session
		if (!session) {
			throw new Error('Failed to create session')
		}

		void trackFirstRunStarted(this.db, session)

		// A person's reply woke an item that waited on a person: say so once the start is committed.
		if ('wokenWorkItemId' in created && created.wokenWorkItemId) {
			void trackWorkWoken({
				workspaceId,
				actorId: params.actorId,
				workItemId: created.wokenWorkItemId,
				cause: 'human_comment',
			})
		}

		await recordEvent(this.db, {
			workspaceId,
			actorId: params.actorId,
			action: 'session_created',
			entityType: 'session',
			entityId: session.id,
			data: {},
		})

		// S2 writer hook · upsert a `conversation → session` `spawned` edge
		// with the spawning message id on metadata. Guarded on `conversationId`
		// (no chat context = no lineage row, per spec §Rabbit holes) and
		// flag-gated on the session's actor inside the helper. Idempotent on
		// the unique index; a session_created re-run never double-writes.
		if (conversationId) {
			await writeSpawnedEdge(this.db, {
				workspaceId,
				conversationId,
				sessionId: session.id,
				sessionActorId: params.actorId,
				messageId: conversationMessageId,
			})
		}

		logger.info(`Session created: ${session.id}`, { workspaceId })

		if (params.autoStart !== false) {
			this.startSession(session.id).catch((err) =>
				logger.error('Session start failed', { sessionId: session.id, error: String(err) }),
			)
		}

		return session
	}

	/**
	 * Find a currently-usable interactive session for a (conversation, agent)
	 * pair and thread — i.e. one that can accept a writeInput() call right now. A null
	 * thread is the main chat; a thread root id is that thread's own session. Fast-path
	 * optimization for the conversation responder; the DB's
	 * sessions_conversation_actor_thread_active_uniq partial unique index is the
	 * authoritative guard against double-spawn, this just avoids an
	 * unnecessary createSession attempt in the common case. Only matches
	 * `running` (not `pending`/`starting`) since writeInput needs a live
	 * stdin attachment, which only exists once launchContainer has completed.
	 */
	async findActiveConversationSession(
		conversationId: string,
		actorId: string,
		threadRootId: number | null = null,
	): Promise<typeof sessions.$inferSelect | null> {
		const [row] = await this.db
			.select()
			.from(sessions)
			.where(
				and(
					eq(sessions.conversationId, conversationId),
					eq(sessions.actorId, actorId),
					matchThread(sessions.threadRootId, threadRootId),
					eq(sessions.interactive, true),
					eq(sessions.status, 'running'),
				),
			)
			.limit(1)
		return row ?? null
	}

	/**
	 * Like findActiveConversationSession, but also matches sessions still on
	 * their way up (pending/starting/queued). Used by the conversation
	 * responder to decide between "write now" (running), "buffer the turn
	 * until stdin attaches" (booting), and "spawn fresh" (none).
	 */
	async findConversationSessionAnyActive(
		conversationId: string,
		actorId: string,
		threadRootId: number | null = null,
	): Promise<typeof sessions.$inferSelect | null> {
		const [row] = await this.db
			.select()
			.from(sessions)
			.where(
				and(
					eq(sessions.conversationId, conversationId),
					eq(sessions.actorId, actorId),
					matchThread(sessions.threadRootId, threadRootId),
					eq(sessions.interactive, true),
					inArray(sessions.status, ['pending', 'starting', 'queued', 'running']),
				),
			)
			.limit(1)
		return row ?? null
	}

	/**
	 * Delivers every turn buffered in conversation_pending_turns for this
	 * session's (conversation, agent, thread) — the thread is read from the
	 * session row (null = main chat), so a session never drains another
	 * thread's turns. Messages that arrived while the
	 * session was still booting. Rows are claimed atomically with
	 * DELETE ... RETURNING so a concurrent drain (post-boot hook racing the
	 * responder's own re-check) can't double-deliver a turn. A turn whose
	 * writeInput fails is re-parked (with everything after it) for the next
	 * drain: a transient delivery error must not lose the message while the
	 * session stays running — only a dead session is covered by the next
	 * spawn's seed history.
	 */
	async drainPendingConversationTurns(sessionId: string): Promise<void> {
		const [session] = await this.db
			.select({
				interactive: sessions.interactive,
				conversationId: sessions.conversationId,
				actorId: sessions.actorId,
				threadRootId: sessions.threadRootId,
			})
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)
		if (!session?.interactive || !session.conversationId) return

		const claimed = await this.db
			.delete(conversationPendingTurns)
			.where(
				and(
					eq(conversationPendingTurns.conversationId, session.conversationId),
					eq(conversationPendingTurns.actorId, session.actorId),
					matchThread(conversationPendingTurns.threadRootId, session.threadRootId),
				),
			)
			.returning()
		if (claimed.length === 0) return

		claimed.sort((a, b) => a.messageId - b.messageId)
		logger.info(`Draining ${claimed.length} buffered conversation turn(s)`, {
			sessionId,
			conversationId: session.conversationId,
		})
		for (let i = 0; i < claimed.length; i++) {
			const turn = claimed[i] as (typeof claimed)[number]
			try {
				await this.writeInput(
					sessionId,
					turn.payload as StreamJsonUserMessage,
					undefined,
					turn.messageId,
				)
			} catch (err) {
				logger.error('Failed to deliver buffered conversation turn — re-parking remainder', {
					sessionId,
					messageId: turn.messageId,
					error: String(err),
				})
				// Give the claimed-but-undelivered rows back so the next drain
				// (next message, or next session's boot hook) retries them.
				// DO NOTHING on conflict: a concurrent edit may have re-buffered
				// a newer payload for the same key, and that one must win.
				await this.db
					.insert(conversationPendingTurns)
					.values(
						claimed.slice(i).map((t) => ({
							conversationId: t.conversationId,
							actorId: t.actorId,
							messageId: t.messageId,
							threadRootId: t.threadRootId,
							payload: t.payload,
						})),
					)
					.onConflictDoNothing()
					.catch((reinsertErr: unknown) =>
						logger.error('Failed to re-park undelivered conversation turns', {
							sessionId,
							error: String(reinsertErr),
						}),
					)
				break
			}
		}
	}

	async startSession(sessionId: string): Promise<void> {
		const [session] = await this.db
			.select()
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)

		if (!session || (session.status !== 'pending' && session.status !== 'queued')) {
			throw new Error(`Session ${sessionId} not found or not in pending/queued state`)
		}

		// Unconditional dispatch-entry marker, emitted before any capacity check,
		// queue handoff or lock. A session stuck in `starting` with this row
		// present was entered but not dispatched; without it, dispatch never ran.
		await recordEvent(this.db, {
			workspaceId: session.workspaceId,
			actorId: session.actorId,
			action: 'dispatch_entered',
			entityType: 'session',
			entityId: sessionId,
			data: {},
		})

		// Chat sessions (conversationId set) are exempt from the workspace concurrency
		// limit — a live human is waiting on the other end, which is more urgent than
		// queuing behind background/trigger sessions. They also don't count against
		// other sessions' capacity — see the isNull(conversationId) filter in hasCapacity().
		// They still have their own, separate aggregate cap (hasChatCapacity) so a
		// workspace with many conversations can't spawn unbounded containers.
		const isChatSession = Boolean(session.conversationId)

		// Check the applicable concurrency limit — queue instead of rejecting
		const hasCapacity = isChatSession
			? await this.hasChatCapacity(session.workspaceId)
			: await this.hasCapacity(session.workspaceId)
		if (!hasCapacity) {
			await this.db
				.update(sessions)
				.set({ status: 'queued', updatedAt: new Date() })
				.where(eq(sessions.id, sessionId))

			await this.insertSystemLog(sessionId, 'Session queued — waiting for capacity')
			logger.info(`Session queued: ${sessionId}`, { workspaceId: session.workspaceId })
			return
		}

		// Update status to starting
		await this.db
			.update(sessions)
			.set({ status: 'starting', updatedAt: new Date() })
			.where(eq(sessions.id, sessionId))

		// Production path: hand off to the dispatch queue, which routes through
		// `SessionDispatcher` to an agent_servers row over HTTPS. The agent-
		// server pulls its own /agent workspace from S3 (T8), so we don't
		// pre-stage a temp dir locally — we only own the queue handoff.
		if (this.dispatchQueue) {
			try {
				// Mark the row as waiting on a machine before it is enqueued. The row
				// otherwise keeps its default session_state='queued', which the
				// reaper's queued-rescue reads as a dead driver after 2 min: it
				// re-fires _driveToRunning, startSession throws on the 'starting'
				// status, and boot-stall fails the row as startup_stalled 5 min later
				// while it is still legitimately waiting for a slot. Written before
				// enqueue so it cannot overwrite the dispatcher's 'running'.
				await this.db
					.update(sessions)
					.set({ sessionState: 'waiting_for_machine', stateEnteredAt: new Date() })
					.where(and(eq(sessions.id, sessionId), eq(sessions.status, 'starting')))
				await this.dispatchQueue.enqueue(sessionId)
				logger.info(`Session enqueued for remote dispatch: ${sessionId}`, {
					workspaceId: session.workspaceId,
				})
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err)
				// settleSession is the only writer of terminal sessions.status. Enqueue
				// failed before the session ever reached an agent-server, so there's
				// nothing to stop and no /agent workspace to push — skip both. Classify
				// as dispatch_failure so the settle-side event row lines up with the
				// dispatch-queue's own permanent-failure path. Guarded so a settle
				// failure does not mask the original enqueue error rethrown below.
				try {
					await settleSession(
						sessionId,
						{
							kind: 'fail',
							classification: 'dispatch_failure',
							source: 'dispatch-queue',
							reason: `Enqueue failed: ${message}`,
							exitCode: 0,
						},
						this.buildSettleDeps({ skipStop: true, skipPush: true }),
					)
				} catch (settleErr) {
					logger.warn('settleSession failed while surfacing enqueue failure', {
						sessionId,
						error: String(settleErr),
						enqueueError: message,
					})
				}
				// New recordSessionEnded site: this branch never called it, so the
				// remote-dispatch enqueue-failure class of failures was invisible on
				// PostHog. Closes the Criterion 3 numerator hole for this path.
				// startedAt is null here (session never launched), so durationMs is
				// measured from createdAt.
				this.telemetry.recordSessionEnded({
					sessionId,
					endReason: 'failed',
					durationMs: elapsedMs(null, session.createdAt),
					agentServerUrl: LOCAL_RUNTIME_BUCKET,
					contextObjectId: session.initiatedFromObjectId,
				})
				throw err
			}
			return
		}

		try {
			// Pull agent files from S3 to temp dir (chmod 777 so non-root agent user in container can write)
			const tempDir = await mkdtemp(join(tmpdir(), 'anko-session-'))
			for (const sub of ['', 'skills', 'learnings', 'memory', 'workspace']) {
				const dir = sub ? join(tempDir, sub) : tempDir
				if (sub) await mkdir(dir, { recursive: true })
				await chmod(dir, 0o777)
			}
			this.activeSessions.set(sessionId, { tempDir })

			await this.agentStorage.pullAgentFiles(session.actorId, session.workspaceId, tempDir)
			const pullResult = await this.agentStorage.pullWorkspaceSkillsForAgent(
				session.actorId,
				session.workspaceId,
				tempDir,
				{
					sessionId,
					extraSkillNames: [...(await this.loadIntegrationSkills(session)).values()],
					keepAttached: attachedSkillFilter(session),
				},
			)
			await this.reportSkillPullFailures(sessionId, pullResult)

			// Restore workspace from a prior session if requested. Overwrites
			// the staged agent files with the prior session's full /agent/ snapshot,
			// so the agent picks up exactly where the previous session left off.
			if (session.sourceSessionId) {
				// Verify the source session belongs to the same workspace before
				// restoring its snapshot — prevents cross-workspace data leakage.
				const [sourceSession] = await this.db
					.select({ id: sessions.id })
					.from(sessions)
					.where(
						and(
							eq(sessions.id, session.sourceSessionId),
							eq(sessions.workspaceId, session.workspaceId),
						),
					)
				if (!sourceSession) {
					logger.warn('sourceSessionId does not belong to this workspace — skipping restore', {
						sessionId,
						sourceSessionId: session.sourceSessionId,
						workspaceId: session.workspaceId,
					})
				} else {
					const snapshotKey = `session-workspaces/${session.sourceSessionId}.tar.gz`
					if (await this.storage.exists(snapshotKey)) {
						const buf = await this.storage.get(snapshotKey)
						const archivePath = join(tempDir, '_source_snapshot.tar.gz')
						await writeFile(archivePath, buf)
						try {
							await execFileAsync('tar', [
								'-xzf',
								archivePath,
								'-C',
								tempDir,
								'--strip-components=1',
							])
						} finally {
							await rm(archivePath, { force: true })
						}
						await this.insertSystemLog(
							sessionId,
							`Workspace restored from session ${session.sourceSessionId}`,
						)
						logger.info('Workspace restored from source session', {
							sessionId,
							sourceSessionId: session.sourceSessionId,
						})
					} else {
						logger.warn('Source session workspace snapshot not found — starting fresh', {
							sessionId,
							sourceSessionId: session.sourceSessionId,
						})
					}
				}
			}

			// Build env vars and launch container. Let launchContainer derive
			// the container name from session.id so re-entry (e.g. a watchdog
			// retry) doesn't collide with a Docker name we forced ourselves.
			const containerId = await this.launchContainer(session, tempDir)

			const startedAt = new Date()
			await this.db
				.update(sessions)
				.set({
					status: 'running',
					sessionState: 'running',
					stateEnteredAt: startedAt,
					containerId,
					startedAt,
					timeoutAt: this.computeTimeout(session),
					updatedAt: startedAt,
				})
				.where(eq(sessions.id, sessionId))

			// Notify the frontend the session is actually running now — without
			// this, useActiveSessionsForConversation (and other "agent is
			// working" surfaces) never refetch past their last 'pending'-status
			// snapshot from session_created, so the chat typing indicator never
			// appears even though the agent is live.
			await recordEvent(this.db, {
				workspaceId: session.workspaceId,
				actorId: session.actorId,
				action: 'session_started',
				entityType: 'session',
				entityId: sessionId,
				data: {},
			})

			// Deliver any chat messages that arrived while this session was
			// booting — buffered by the conversation responder instead of being
			// dropped. Must run after the seed turn (written inside
			// launchContainer) so turn order matches the conversation.
			if (session.interactive && session.conversationId) {
				await this.drainPendingConversationTurns(sessionId).catch((err) =>
					logger.error('Failed to drain buffered conversation turns after start', {
						sessionId,
						error: String(err),
					}),
				)
			}

			logger.info(`Session started: ${sessionId}`, { containerId })

			const sessionStartLatencyMs = session.createdAt
				? startedAt.getTime() - session.createdAt.getTime()
				: 0
			this.telemetry.recordSessionStarted({
				sessionId,
				agentServerUrl: LOCAL_RUNTIME_BUCKET,
				sessionStartLatencyMs,
			})
			// Per-session isolation is structural in Docker (separate cgroup, separate
			// bind-mounted /agent tempDir). The future agent-server runtime (T2) will
			// swap in a real probe — until then this is a literal observation, not a
			// placeholder.
			this.telemetry.recordCrossSessionCheck({
				sessionId,
				agentServerUrl: LOCAL_RUNTIME_BUCKET,
				hostIsolationOk: true,
			})

			// Start streaming logs
			this.streamContainerLogs(sessionId, containerId)

			// Watch for container exit
			this.watchContainerExit(sessionId, containerId)
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err)
			// A missing-credentials failure is classified rather than left as a
			// bare string, so the UI and `get_session` show why instead of a raw
			// internal message. Everything else keeps today's shape.
			const launchFailureReason =
				err instanceof LlmCredentialsUnavailableError ? err.toFailureReason() : null
			const launchFailureRetryAt =
				err instanceof SubscriptionStillLimitedError ? pickRetryAt(launchFailureReason) : null
			// settleSession is the only writer of terminal sessions.status. The
			// container never came up, so there's nothing to stop and no /agent
			// workspace to push — startup_stalled is the classification the
			// settle-side spec pairs with a launch that never reached running.
			// Wrapped in its own try/catch so a settle failure (e.g. session
			// row raced away by another writer) does not mask the underlying
			// launch error the caller expects to see rethrown below.
			try {
				await settleSession(
					sessionId,
					{
						kind: 'fail',
						classification: 'startup_stalled',
						source: 'sandbox-exit',
						reason: launchFailureReason?.human_message ?? message,
						exitCode: 0,
						...(launchFailureReason ? { failureReason: launchFailureReason } : {}),
						// A retry that found every login still limited goes back in the queue for the reset.
						...(launchFailureRetryAt ? { retryAt: launchFailureRetryAt } : {}),
					},
					this.buildSettleDeps({ skipStop: true, skipPush: true }),
				)
			} catch (settleErr) {
				logger.warn('settleSession failed while surfacing launch failure', {
					sessionId,
					error: String(settleErr),
					launchError: message,
				})
			}

			if (launchFailureReason) {
				await this.insertSystemLog(sessionId, launchFailureReason.human_message).catch((logErr) =>
					logger.warn('Failed to append credential-failure log line', {
						sessionId,
						error: String(logErr),
					}),
				)
			}

			this.telemetry.recordSessionEnded({
				sessionId,
				endReason: 'failed',
				durationMs: elapsedMs(null, session.createdAt),
				agentServerUrl: LOCAL_RUNTIME_BUCKET,
				contextObjectId: session.initiatedFromObjectId,
			})

			this.containers.detachStdin(sessionId)
			await this.clearActiveSession(sessionId)
			await this.cleanupSession(sessionId)
			throw err
		}
	}

	/**
	 * Deliver a user turn to an interactive session's stdin. Routes to the remote
	 * agent-server when the session was dispatched there, otherwise writes to the
	 * local Docker stdin stream. Caller must have already validated the session is
	 * interactive and in `running` state.
	 *
	 * `maskinAttachments`, if provided, is a Maskin-only side-channel: it is NOT
	 * forwarded to the CLI's stdin (which would risk a future CLI rejecting
	 * unknown fields), but IS tacked onto the JSON envelope persisted in
	 * `session_logs` so reload-from-history can render attached file cards on
	 * the user turn without a second POST to `/files`.
	 *
	 * `conversationMessageId`, if provided, is the same kind of Maskin-only
	 * side-channel tag (never sent to the CLI) — the `messages.id` of the chat
	 * message that triggered this turn. It lets the frontend segment a single
	 * long-running interactive session's accumulated logs back into per-message
	 * chunks, so the chat UI can show a separate activity dropdown under each
	 * message instead of one dropdown that mixes every turn of the conversation.
	 */
	async writeInput(
		sessionId: string,
		payload: StreamJsonUserMessage,
		maskinAttachments?: unknown[],
		conversationMessageId?: number,
		/**
		 * Extra fields for the persisted log envelope ONLY — never written to
		 * the CLI's stdin. Used to mark a turn replay, so the transcript can tell
		 * it apart from the human sending the same thing again.
		 */
		logTags?: Record<string, unknown>,
		/** Images the agent sees with this turn. Not kept in the session log: only the text is. */
		images?: TurnImage[],
	): Promise<void> {
		const [session] = await this.db
			.select()
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)

		if (session?.agentServerId) {
			const [serverRow] = await this.db
				.select({ id: agentServers.id, url: agentServers.url, secret: agentServers.secret })
				.from(agentServers)
				.where(eq(agentServers.id, session.agentServerId))
				.limit(1)
			if (!serverRow) {
				throw new Error(`Agent server ${session.agentServerId} not found`)
			}
			const client = new AgentServerClient({ server: serverRow })
			await client.sendInput(sessionId, payload, images)
		} else {
			await this.containers.write(
				sessionId,
				images && images.length > 0 ? userTurnWithImages(payload, images) : payload,
			)
		}

		// The CLI does not echo the user turn back to stdout — only the
		// assistant response. Persist the same JSON envelope we wrote to
		// stdin as a stdout-stream log row so historical transcripts and the
		// live SSE feed can render the user's turn alongside the agent's
		// reply.
		const persistedEnvelope = {
			...payload,
			...(maskinAttachments && maskinAttachments.length > 0
				? { maskin_attachments: maskinAttachments }
				: {}),
			...(conversationMessageId !== undefined ? { maskin_message_id: conversationMessageId } : {}),
			...(logTags ?? {}),
		}
		const [log] = await this.db
			.insert(sessionLogs)
			.values({
				sessionId,
				stream: 'stdout',
				content: JSON.stringify(persistedEnvelope),
			})
			.returning()
		if (log) {
			this.emit('log', {
				sessionId,
				logId: log.id,
				stream: 'stdout',
				data: log.content,
			} satisfies SessionLogEvent)
		}
		this.emit('turn', { sessionId, phase: 'started' } satisfies SessionTurnEvent)
	}

	/**
	 * Switch a live interactive session's CLI onto another model for its next
	 * turns, keeping the conversation so far. Routes like writeInput (remote
	 * agent-server or local container), but nothing is persisted to session_logs:
	 * it is a control message, not a turn, and the transcript has no use for it.
	 */
	async setSessionModel(sessionId: string, model: string): Promise<void> {
		const [session] = await this.db
			.select({ agentServerId: sessions.agentServerId })
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)

		if (session?.agentServerId) {
			const [serverRow] = await this.db
				.select({ id: agentServers.id, url: agentServers.url, secret: agentServers.secret })
				.from(agentServers)
				.where(eq(agentServers.id, session.agentServerId))
				.limit(1)
			if (!serverRow) {
				throw new Error(`Agent server ${session.agentServerId} not found`)
			}
			await new AgentServerClient({ server: serverRow }).setModel(sessionId, model)
			return
		}
		await this.containers.write(sessionId, buildSetModelRequest(model, randomUUID()))
	}

	async stopSession(sessionId: string): Promise<void> {
		const [session] = await this.db
			.select()
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)

		if (!session) {
			throw new Error(`Session ${sessionId} not found or has no container`)
		}

		if (session.agentServerId) {
			const [serverRow] = await this.db
				.select({ id: agentServers.id, url: agentServers.url, secret: agentServers.secret })
				.from(agentServers)
				.where(eq(agentServers.id, session.agentServerId))
				.limit(1)
			if (!serverRow) {
				throw new Error(`Agent server ${session.agentServerId} not found`)
			}
			const client = new AgentServerClient({ server: serverRow })
			// Recorded before the RPC: the agent-server's own completion report can
			// reach markRemoteSessionComplete while this call is still in flight, and
			// it needs to know the exit was a stop.
			this.stopRequested.add(sessionId)
			try {
				// User-initiated stop from `SessionManager.stopSession` — settle
				// runs later via `markRemoteSessionComplete`, so this call just
				// tears the sandbox down and reports the outcome (unused here).
				await client.stopSession(sessionId, { reason: 'stop', source: 'user-stop' })
			} catch (err) {
				this.stopRequested.delete(sessionId)
				// Sanitize before rethrowing — the route handler surfaces this
				// message verbatim to the API caller (apps/dev/src/routes/sessions.ts),
				// and AgentServerHttpError's raw message embeds the agent-server's
				// internal URL plus up to 200 chars of its HTTP response body, which
				// must not reach an external client. Full details still go to the log.
				if (err instanceof AgentServerAuthError) {
					logger.error(
						'agent-server rejected bearer token while stopping session — secret rotation race',
						{ sessionId, agentServerId: serverRow.id, agentServerUrl: serverRow.url },
					)
					throw new Error(`Failed to stop session ${sessionId}: agent-server rejected bearer token`)
				}
				if (err instanceof AgentServerHttpError) {
					logger.error('agent-server returned an error while stopping session', {
						sessionId,
						agentServerId: serverRow.id,
						agentServerUrl: serverRow.url,
						status: err.status,
						body: err.body,
					})
					throw new Error(
						`Failed to stop session ${sessionId}: agent-server returned HTTP ${err.status}`,
					)
				}
				// Anything else (e.g. a raw network/DNS failure thrown by fetch inside
				// postJson) isn't a typed AgentServerClient error and carries no
				// built-in sanitization — its raw message can still embed internal
				// details. Sanitize it the same way as the two branches above instead
				// of rethrowing unmodified; full details still go to the log.
				logger.error('unexpected error while stopping session on agent-server', {
					sessionId,
					agentServerId: serverRow.id,
					agentServerUrl: serverRow.url,
					error: String(err),
				})
				throw new Error(`Failed to stop session ${sessionId}: agent-server request failed`)
			}
			// Remote sessions have no local exit watcher — the agent-server's own
			// completion monitor lives in that process's memory and may already be
			// gone (e.g. after a redeploy), so it can never call back to report
			// completion. Treat this explicit, successful stop as authoritative
			// instead of waiting on a callback that might never arrive.
			//
			// This settles the session as user_stopped, once, and that is final: the
			// agent-server's own monitorSession loop is usually still alive (a stop
			// request doesn't kill that process) and will independently POST a
			// /sessions/:id/complete report a few seconds later with a real exit
			// code (see FORCED_STOP_EXIT_CODE in apps/agent-server/src/index.ts).
			// That report finds the row already stopped, so it emits no second event
			// and only back-fills the exit code and usage — see
			// handleDroppedRemoteReport.
			//
			// A `false` return means the stop write couldn't even be
			// confirmed (DB unreachable) — this method's own caller already
			// treats the sandbox-level stop as successful (the remote kill
			// already happened), so there's nothing to retry or rethrow here;
			// just make the gap visible in logs instead of swallowing it
			// silently, since the genuine /complete report may also race a
			// down DB and there'd otherwise be no trace of either write.
			const confirmed = await this.markRemoteSessionComplete(sessionId, null, {
				stoppedByUser: true,
			})
			if (!confirmed) {
				logger.warn('Stop write could not be confirmed (DB unreachable)', {
					sessionId,
				})
			}
			return
		}

		if (!session.containerId) {
			throw new Error(`Session ${sessionId} not found or has no container`)
		}

		this.stopRequested.add(sessionId)
		this.containers.detachStdin(sessionId)
		await this.containers.stop(session.containerId)
		// handleCompletion will be called by the exit watcher
	}

	/**
	 * Stops the sandboxes of sessions whose rows were just deleted (workspace purge). stopSession
	 * cannot be used: it reads the row, which is gone. This reuses the same teardown settleSession
	 * runs (agent-server /stop RPC for remote sessions, ContainerManager for local ones). Best
	 * effort and never throws: a failure leaves a sandbox for the idle/wall timeouts to reap.
	 */
	async stopSandboxesForPurge(
		rows: {
			id: string
			workspaceId: string
			containerId: string | null
			agentServerId: string | null
		}[],
	): Promise<void> {
		for (const r of rows) {
			try {
				if (!r.agentServerId) this.stopRequested.add(r.id)
				await this.settleStopSandbox(
					{ ...r, actorId: '', status: 'running' } as unknown as SessionSettleRow,
					{
						kind: 'stop',
						classification: 'human_stop',
						source: 'user-stop',
						reason: 'workspace deleted',
					},
				)
			} catch (err) {
				logger.warn('purge: stopping session sandbox failed', {
					sessionId: r.id,
					error: String(err),
				})
			}
		}
	}

	/**
	 * Copy the container's /agent/ directory to S3 as session-workspaces/{sessionId}.tar.gz
	 * so continuation sessions can restore from it via sourceSessionId. Works on stopped
	 * containers (before docker rm). Called non-fatally from handleCompletion.
	 */
	private async snapshotWorkspaceAfterExit(sessionId: string, containerId: string): Promise<void> {
		const tarStream = await this.containers.copyFrom(containerId, '/agent/')
		await this.storage.put(`session-workspaces/${sessionId}.tar.gz`, tarStream.pipe(createGzip()))
		logger.info('Workspace snapshot saved', { sessionId })
	}

	/**
	 * Build the SettleDependencies wired to this manager's local Docker path
	 * and the agent-server RPC path — settleSession's post-commit side-effects
	 * flow through these callbacks. Callers pass `skipStop` / `skipPush` when
	 * they already handled the sandbox lifecycle themselves (e.g. pauseSession
	 * stopped and removed the container as part of the snapshot flow, so a
	 * redundant stop-callback would 404 on a container that's already gone).
	 */
	private buildSettleDeps(
		opts: { skipStop?: boolean; skipPush?: boolean } = {},
	): SettleDependencies {
		return {
			db: this.db,
			stopSandbox: opts.skipStop
				? async () => 'skipped-none-live'
				: (row, outcome) => this.settleStopSandbox(row, outcome),
			pushAgentFiles: opts.skipPush
				? async () => 'skipped-no-workspace'
				: (row, outcome) => this.settlePushAgentFiles(row, outcome),
			debitCredits: (row) => this.debitCreditIfApplicable(row.workspaceId, row.actorId, row.id),
		}
	}

	/**
	 * settleSession's stopSandbox callback. Routes the terminal-side sandbox
	 * teardown by host: remote sessions hit the agent-server /stop RPC (the
	 * one whose body carries `{ reason, source }` and whose response returns
	 * `{ stopped }`), local sessions call ContainerManager directly. Both
	 * paths are idempotent and best-effort — the return value classifies
	 * whether a live sandbox was actually stopped, was already gone, or the
	 * stop attempt failed outright.
	 */
	private async settleStopSandbox(
		row: SessionSettleRow,
		outcome: SettleOutcome,
	): Promise<StoppedSandboxOutcome> {
		if (row.agentServerId) {
			try {
				const [serverRow] = await this.db
					.select({
						id: agentServers.id,
						url: agentServers.url,
						secret: agentServers.secret,
					})
					.from(agentServers)
					.where(eq(agentServers.id, row.agentServerId))
					.limit(1)
				if (!serverRow) return 'skipped-none-live'
				const client = new AgentServerClient({ server: serverRow })
				const resp = await client.stopSession(row.id, {
					reason: outcome.kind,
					source: outcome.source,
				})
				if (resp.stopped === 'sandbox-not-found' || resp.stopped === 'sandbox-already-gone') {
					return 'skipped-none-live'
				}
				return 'remote'
			} catch (err) {
				logger.warn('settleSession stopSandbox (remote) failed', {
					sessionId: row.id,
					source: outcome.source,
					error: String(err),
				})
				return 'skipped-error'
			}
		}
		if (row.containerId) {
			try {
				this.containers.detachStdin(row.id)
				await this.containers.stop(row.containerId)
				return 'local'
			} catch (err) {
				logger.warn('settleSession stopSandbox (local) failed', {
					sessionId: row.id,
					containerId: row.containerId,
					error: String(err),
				})
				return 'skipped-error'
			}
		}
		return 'skipped-none-live'
	}

	/**
	 * settleSession's pushAgentFiles callback. Local sessions read
	 * `learnings/` and `memory/` from the tempDir this manager staged at
	 * session start; remote sessions call the agent-server /push-agent-files
	 * RPC and hand it the workspace-scoped `keyPrefix` so the write lands at
	 * the exact key the concurrent bet's boot-side memory staging pulls from.
	 */
	private async settlePushAgentFiles(
		row: SessionSettleRow,
		outcome: SettleOutcome,
	): Promise<PushedAgentFilesOutcome> {
		if (row.agentServerId) {
			try {
				const [serverRow] = await this.db
					.select({
						id: agentServers.id,
						url: agentServers.url,
						secret: agentServers.secret,
					})
					.from(agentServers)
					.where(eq(agentServers.id, row.agentServerId))
					.limit(1)
				if (!serverRow) return 'skipped-no-workspace'
				const client = new AgentServerClient({ server: serverRow })
				const resp = await client.pushAgentFiles(row.id, {
					directories: [...AGENT_PUSH_DIRECTORIES],
					keyPrefix: `agents/${row.workspaceId}/${row.actorId}`,
				})
				return resp.errors.length > 0 ? 'failed' : 'ok'
			} catch (err) {
				logger.warn('settleSession pushAgentFiles (remote) failed', {
					sessionId: row.id,
					classification: outcome.classification,
					error: String(err),
				})
				return 'failed'
			}
		}
		const sessionData = this.activeSessions.get(row.id)
		if (!sessionData) return 'skipped-no-workspace'
		try {
			await this.agentStorage.pushAgentFiles(
				row.actorId,
				row.workspaceId,
				row.id,
				sessionData.tempDir,
			)
			return 'ok'
		} catch (err) {
			logger.warn('settleSession pushAgentFiles (local) failed', {
				sessionId: row.id,
				classification: outcome.classification,
				error: String(err),
			})
			return 'failed'
		}
	}

	async pauseSession(sessionId: string): Promise<void> {
		const [session] = await this.db
			.select()
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)

		if (!session || session.status !== 'running' || !session.containerId) {
			throw new Error(`Session ${sessionId} not in running state`)
		}

		// A remote session's sandbox lives on the agent-server, so the local Docker
		// check below would always call it gone and mark a live session failed.
		// It has its own pause: the agent-server saves the workspace to storage when
		// the sandbox ends, and the report that follows settles the row as paused.
		if (session.agentServerId) {
			await this.pauseRemoteSession(session)
			return
		}

		// Self-heal: if the container disappeared (stopped or removed externally),
		// the session can never be snapshotted. Mark it failed and exit so the
		// auto-pause loop stops retrying every minute.
		if (!(await this.isContainerAlive(session.containerId))) {
			await this.markSessionFailedAfterContainerLoss(session.id, session.workspaceId)
			return
		}

		await this.db
			.update(sessions)
			.set({ status: 'snapshotting', updatedAt: new Date() })
			.where(eq(sessions.id, sessionId))

		try {
			// dockerode's getArchive (copyFrom) already returns a tar archive of
			// the container path — entries are prefixed with `agent/`. Stream
			// that straight to S3 with no extra packaging.
			//
			// The earlier implementation ran `tar -czf /tmp/snapshot.tar.gz
			// /agent/` inside the container and then copied THAT file out,
			// which wrapped the gzipped tar in a second (uncompressed) tar from
			// dockerode. The bytes saved to S3 were `tar(snapshot.tar.gz)`, not
			// `snapshot.tar.gz`, so `tar -xzf` on resume always failed with
			// "not in gzip format" and the resume catch block silently marked
			// the session failed — losing the workspace.
			const tarStream = await this.containers.copyFrom(session.containerId, '/agent/')

			const snapshotKey = `snapshots/${sessionId}.tar`
			await this.storage.put(snapshotKey, tarStream as import('node:stream').Readable)

			// Stop and remove container
			this.containers.detachStdin(sessionId)
			await this.containers.stop(session.containerId)
			await this.containers.remove(session.containerId)

			// settleSession is the only writer of terminal sessions.status. The
			// container was already stopped and removed above, and a paused
			// session's /agent files are captured by the snapshot tar rather than
			// pushed to the per-agent prefix — skip both side-effects.
			await settleSession(
				sessionId,
				{
					kind: 'pause',
					classification: 'idle_timeout',
					source: 'idle-watcher',
					snapshotKey,
				},
				this.buildSettleDeps({ skipStop: true, skipPush: true }),
			)

			await this.insertSystemLog(sessionId, 'Session paused and snapshot saved')

			// Pausing is the common terminal-ish state for interactive sessions
			// sitting idle between turns — persist whatever usage this segment
			// accrued before the log buffer is cleared below, and debit credits
			// for it, or the billing page silently shows 0 usage forever for a
			// session that never technically "completes". Must run before
			// cleanupSession() clears the in-memory stdout tail this reads.
			const llmRoute = (session.config as Record<string, unknown>)?.llm_route
			await this.accumulateSessionUsage(sessionId)
			if (llmRoute === LLM_ROUTE_MASKIN_PLAN) {
				await this.debitCreditIfApplicable(session.workspaceId, session.actorId, sessionId)
			}

			await this.cleanupSession(sessionId)

			logger.info(`Session paused: ${sessionId}`)

			// Start next queued session if capacity is available
			await this.drainQueue(session.workspaceId).catch((err) =>
				logger.error('Failed to drain queue after pause', { error: String(err) }),
			)
		} catch (err) {
			// If the container vanished mid-pause, route to terminal-failed state
			// instead of reverting to 'running' (which would be re-retried forever).
			if (isContainerGoneError(err)) {
				await this.markSessionFailedAfterContainerLoss(session.id, session.workspaceId)
				return
			}
			await this.db
				.update(sessions)
				.set({ status: 'running', updatedAt: new Date() })
				.where(eq(sessions.id, sessionId))
			throw err
		}
	}

	/**
	 * Pause a session whose sandbox lives on an agent-server.
	 *
	 * The files are what a pause keeps, as on the local path: the agent restarts
	 * from its saved /agent folder on resume, a running process is not preserved.
	 * The agent-server already saves that folder to storage whenever a sandbox
	 * ends (monitorSession), then reports completion. So pausing is: mark the row
	 * `snapshotting`, stop the sandbox, and let that report settle the row as
	 * paused once the folder is in storage (see finalizeRemotePause). Waits for
	 * that, so callers see the same "paused when this returns" as the local path.
	 */
	private async pauseRemoteSession(session: typeof sessions.$inferSelect): Promise<void> {
		const sessionId = session.id
		const [serverRow] = await this.db
			.select({ id: agentServers.id, url: agentServers.url, secret: agentServers.secret })
			.from(agentServers)
			.where(eq(agentServers.id, session.agentServerId as string))
			.limit(1)
		if (!serverRow) {
			throw new Error(`Agent server ${session.agentServerId} not found`)
		}

		// Compare-and-set, so two pause requests (a double click, a pause racing a
		// stop) cannot both stop the sandbox.
		const [claimed] = await this.db
			.update(sessions)
			.set({ status: 'snapshotting', updatedAt: new Date() })
			.where(and(eq(sessions.id, sessionId), eq(sessions.status, 'running')))
			.returning({ id: sessions.id })
		if (!claimed) {
			throw new Error(`Session ${sessionId} not in running state`)
		}

		// An archive left by an earlier pause or completion of this session would
		// satisfy the existence check below before this pause has uploaded anything.
		// The archive from before was already restored into the sandbox being
		// paused, so dropping it loses nothing.
		const snapshotKey = remoteWorkspaceKey(sessionId)
		await this.storage.delete(snapshotKey).catch((err) =>
			logger.warn('Failed to clear the previous workspace archive before a remote pause', {
				sessionId,
				error: String(err),
			}),
		)

		try {
			await new AgentServerClient({ server: serverRow }).stopSession(sessionId, {
				reason: 'pause',
				source: 'user-stop',
			})
		} catch (err) {
			// The sandbox was not stopped, so the session is still running.
			await this.db
				.update(sessions)
				.set({ status: 'running', updatedAt: new Date() })
				.where(and(eq(sessions.id, sessionId), eq(sessions.status, 'snapshotting')))
			// Same sanitizing as stopSession: this message reaches the API caller and
			// the raw errors embed the agent-server's URL and response body.
			logger.error('agent-server could not stop the sandbox for a pause', {
				sessionId,
				agentServerId: serverRow.id,
				agentServerUrl: serverRow.url,
				error: err instanceof AgentServerHttpError ? `${err.status}: ${err.body}` : String(err),
			})
			if (err instanceof AgentServerAuthError) {
				throw new Error(`Failed to pause session ${sessionId}: agent-server rejected bearer token`)
			}
			if (err instanceof AgentServerHttpError) {
				throw new Error(
					`Failed to pause session ${sessionId}: agent-server returned HTTP ${err.status}`,
				)
			}
			throw new Error(`Failed to pause session ${sessionId}: agent-server request failed`)
		}

		await this.waitForRemotePause(sessionId, snapshotKey)
	}

	/**
	 * Wait for the agent-server's completion report to settle a remote pause, which
	 * it does after the workspace is in storage. If the report never comes (the
	 * agent-server restarted and lost its monitor) the archive itself is the
	 * signal. With neither by the deadline the row is left `snapshotting`: the
	 * upload may just be slow (a large workspace, throttled storage), and failing
	 * the session here would make it unresumable even though the archive can still
	 * land. The report is the authoritative negative signal and settles the row
	 * either way when it arrives (finalizeRemotePause).
	 */
	private async waitForRemotePause(sessionId: string, snapshotKey: string): Promise<void> {
		const deadline = Date.now() + this.remotePauseWaitMs
		let archived = false
		while (Date.now() < deadline) {
			const [row] = await this.db
				.select({ status: sessions.status })
				.from(sessions)
				.where(eq(sessions.id, sessionId))
				.limit(1)
			// Settled by the report (paused), or by someone else.
			if (!row || row.status !== 'snapshotting') return
			// A storage error is not "not there yet": say so, and keep waiting.
			const exists = await this.storage.exists(snapshotKey).catch((err) => {
				logger.warn('Could not check for the workspace archive of a remote pause', {
					sessionId,
					error: String(err),
				})
				return false
			})
			if (exists) {
				archived = true
				break
			}
			await new Promise((resolve) => setTimeout(resolve, this.remotePausePollMs))
		}
		if (!archived) {
			logger.warn(
				'Remote pause still waiting for the workspace archive; leaving it to the report',
				{
					sessionId,
					waitedMs: this.remotePauseWaitMs,
				},
			)
			return
		}
		const finalized = await this.finalizeRemotePause(sessionId)
		if (!finalized) {
			// The row stays `snapshotting`; the completion report (or the reconciler's
			// stalled-pause pass) settles it. finalizeRemotePause has logged why.
			logger.warn('Remote pause not settled by the wait loop; leaving it to the report', {
				sessionId,
			})
		}
	}

	/** Public entry for the reconciler: settle a pause whose completion report never came. */
	async recoverStalledRemotePause(sessionId: string): Promise<boolean> {
		return this.finalizeRemotePause(sessionId)
	}

	/**
	 * Settle a remote session that is `snapshotting`: paused if its workspace
	 * archive reached storage, failed if it did not (it could never be resumed).
	 * Called by the completion report, by the pause's own wait loop and by the
	 * reconciler, which can run in different processes, so the decision and the
	 * settle are serialized on an advisory lock that re-checks the status once held.
	 *
	 * Only the settle is inside the lock. The follow-up work (log, usage, credit,
	 * cleanup, queue) runs after it and is best-effort per step: the row is already
	 * settled, so a retry of the report could not redo any of it, and one failing
	 * step must not skip the rest.
	 *
	 * Returns false only when the outcome could not be recorded (including a
	 * storage error while checking for the archive, which is not "archive missing"),
	 * so the report is retried.
	 */
	private async finalizeRemotePause(sessionId: string): Promise<boolean> {
		let settledPause: { session: typeof sessions.$inferSelect; archived: boolean } | null
		try {
			settledPause = await this.db.transaction(async (tx) => {
				await tx.execute(
					sql`SELECT pg_advisory_xact_lock(hashtextextended(${`remote_pause:${sessionId}`}::text, 0))`,
				)
				const [session] = await tx
					.select()
					.from(sessions)
					.where(eq(sessions.id, sessionId))
					.limit(1)
				if (!session || session.status !== 'snapshotting') return null

				// A storage error throws out of here: only a definite "not found" may
				// fail the session, since the archive may well be there.
				const snapshotKey = remoteWorkspaceKey(sessionId)
				const archived = await this.storage.exists(snapshotKey)

				const settleDeps = this.buildSettleDeps({ skipStop: true, skipPush: true })
				const settled = await settleSession(
					sessionId,
					archived
						? {
								kind: 'pause',
								classification: 'idle_timeout',
								source: 'idle-watcher',
								snapshotKey,
							}
						: {
								kind: 'fail',
								classification: 'sandbox_crash',
								source: 'idle-watcher',
								reason:
									'Pause failed: the session workspace did not reach storage, so it cannot be resumed',
								exitCode: 0,
							},
					settleDeps,
				)
				// A user Stop (not serialized on this lock) settled the row first: it owns
				// the outcome, and its own path did the usage, credit and cleanup.
				if (settled.alreadySettled) return null
				return { session, archived }
			})
		} catch (err) {
			logger.error('Failed to finalize a remote pause', { sessionId, error: String(err) })
			return false
		}
		if (!settledPause) return true

		const { session, archived } = settledPause
		const step = async (label: string, fn: () => Promise<unknown>) => {
			try {
				await fn()
			} catch (err) {
				logger.error(`Remote pause follow-up failed: ${label}`, { sessionId, error: String(err) })
			}
		}

		if (!archived) {
			await step('system log', () =>
				this.insertSystemLog(
					sessionId,
					'Pause failed — the workspace could not be saved, so the session cannot be resumed',
				),
			)
			await step('clear active session', () => this.clearActiveSession(sessionId))
		} else {
			await step('system log', () =>
				this.insertSystemLog(sessionId, 'Session paused and snapshot saved'),
			)
			// Same as the local pause: bank this segment's usage and credit debit now,
			// since a paused session may never reach a terminal status.
			await step('accumulate usage', () => this.accumulateSessionUsage(sessionId))
			if ((session.config as Record<string, unknown>)?.llm_route === LLM_ROUTE_MASKIN_PLAN) {
				await step('debit credit', () =>
					this.debitCreditIfApplicable(session.workspaceId, session.actorId, sessionId),
				)
			}
			logger.info(`Remote session paused: ${sessionId}`)
		}
		await step('cleanup', () => this.cleanupSession(sessionId))
		await step('drain queue', () => this.drainQueue(session.workspaceId))
		return true
	}

	/**
	 * Resume a paused remote session: put the row back in the dispatch queue.
	 * The workspace is in storage under the session's own id, and the agent-server
	 * restores it from there when it starts the sandbox, on any server, so the
	 * old server pin is dropped. The agent restarts from its saved files, like the
	 * local resume.
	 */
	private async resumeRemoteSession(session: typeof sessions.$inferSelect): Promise<void> {
		const sessionId = session.id
		await recordEvent(this.db, {
			workspaceId: session.workspaceId,
			actorId: session.actorId,
			action: 'resume_entered',
			entityType: 'session',
			entityId: sessionId,
			data: {},
		})

		// Compare-and-set so two resume requests cannot both dispatch a sandbox.
		const [claimed] = await this.db
			.update(sessions)
			.set({
				status: 'pending',
				sessionState: 'queued',
				stateEnteredAt: new Date(),
				agentServerId: null,
				containerId: null,
				snapshotPath: null,
				updatedAt: new Date(),
			})
			.where(and(eq(sessions.id, sessionId), eq(sessions.status, 'paused')))
			.returning({ id: sessions.id })
		if (!claimed) {
			throw new Error(`Session ${sessionId} not in paused state or no snapshot`)
		}

		await recordEvent(this.db, {
			workspaceId: session.workspaceId,
			actorId: session.actorId,
			action: 'session_resumed',
			entityType: 'session',
			entityId: sessionId,
			data: {},
		})
		await this.insertSystemLog(sessionId, SESSION_RESUMED_LOG)

		// From here it is an ordinary dispatch: capacity check, queue, an agent-server
		// picked, the workspace restored from storage, the sandbox started.
		await this.startSession(sessionId)
		logger.info(`Remote session resumed: ${sessionId}`)
	}

	private async isContainerAlive(containerId: string): Promise<boolean> {
		try {
			const status = await this.containers.inspect(containerId)
			return status.running
		} catch {
			return false
		}
	}

	/**
	 * Self-heal a session row that the DB still shows as active but whose
	 * container/stdin is actually gone — e.g. a local Docker container that
	 * exited or was reaped while this process wasn't watching it (a backend
	 * restart drops the in-memory `watchContainerExit` poll and
	 * `ContainerManager.stdinStreams` entry, leaving the row orphaned at
	 * `running`). Also used directly by callers (e.g. the conversation
	 * responder) that already know from a failed `writeInput` that a session
	 * is dead, so the row stops blocking `sessions_conversation_actor_thread_active_uniq`
	 * for a fresh session.
	 */
	async markSessionFailedAfterContainerLoss(
		sessionId: string,
		workspaceId: string,
		reason = CONTAINER_LOST_MESSAGE,
	): Promise<void> {
		const [existing] = await this.db
			.select({
				startedAt: sessions.startedAt,
				createdAt: sessions.createdAt,
				// Extended for the runtime_session_ended telemetry site below
				// (v2 §3.5) — this row has no session_failed emit that already
				// carries the enrichment, so the telemetry payload is the only
				// place Criterion 3 can see the context on this branch.
				initiatedFromObjectId: sessions.initiatedFromObjectId,
			})
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)

		// settleSession is the only writer of terminal sessions.status. The
		// container is already gone by definition on this path (that's why we
		// are here) — skip the stop callback; push is skipped too since a
		// failed sandbox may have left the on-disk tempDir half-written.
		const settled = await settleSession(
			sessionId,
			{
				kind: 'fail',
				classification: 'sandbox_crash',
				source: 'reaper',
				reason,
				exitCode: 0,
				failureReason: CONTAINER_LOST_FAILURE_REASON,
			},
			this.buildSettleDeps({ skipStop: true, skipPush: true }),
		)
		if (settled.alreadySettled) return
		// containerId was already null-eligible on failure, but settleSession
		// doesn't touch it for kind='fail' — clear it explicitly so the row
		// no longer points at a container Docker has already reaped.
		await this.db
			.update(sessions)
			.set({ containerId: null, updatedAt: new Date() })
			.where(eq(sessions.id, sessionId))

		await this.insertSystemLog(sessionId, `${reason} — session marked failed`).catch((err) =>
			logger.warn('Failed to insert system log for container-loss cleanup', {
				sessionId,
				error: String(err),
			}),
		)

		if (existing) {
			this.telemetry.recordSessionEnded({
				sessionId,
				endReason: 'failed',
				durationMs: elapsedMs(existing.startedAt, existing.createdAt),
				agentServerUrl: LOCAL_RUNTIME_BUCKET,
				contextObjectId: existing.initiatedFromObjectId,
			})
		}

		await this.clearActiveSession(sessionId).catch(() => {})

		this.containers.detachStdin(sessionId)
		await this.cleanupSession(sessionId).catch(() => {})

		logger.warn('Session marked failed after container loss', { sessionId })

		await this.drainQueue(workspaceId).catch((err) =>
			logger.error('Failed to drain queue after container-loss cleanup', { error: String(err) }),
		)
	}

	async resumeSession(sessionId: string): Promise<void> {
		const [session] = await this.db
			.select()
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)

		if (!session || session.status !== 'paused' || !session.snapshotPath) {
			throw new Error(`Session ${sessionId} not in paused state or no snapshot`)
		}

		// A session paused on an agent-server resumes on one: its workspace is in
		// storage, not in a local snapshot.
		if (session.agentServerId) {
			await this.resumeRemoteSession(session)
			return
		}

		// Unconditional resume-entry marker, emitted before the `starting`
		// transition and before any lock. The `session_resumed` marker below is
		// post-launch, so a resume that stalls mid-path writes nothing without
		// this and reads as a dispatch-origin stall (no `dispatch_entered`).
		await recordEvent(this.db, {
			workspaceId: session.workspaceId,
			actorId: session.actorId,
			action: 'resume_entered',
			entityType: 'session',
			entityId: sessionId,
			data: {},
		})

		await this.db
			.update(sessions)
			.set({ status: 'starting', updatedAt: new Date() })
			.where(eq(sessions.id, sessionId))

		try {
			// Download and extract snapshot
			const snapshotBuffer = await this.storage.get(session.snapshotPath)
			const tempDir = await mkdtemp(join(tmpdir(), 'anko-session-'))
			await chmod(tempDir, 0o777)
			this.activeSessions.set(sessionId, { tempDir })

			const snapshotPath = join(tempDir, 'snapshot.tar')
			await writeFile(snapshotPath, snapshotBuffer)
			// The snapshot is an uncompressed tar from dockerode's getArchive,
			// rooted at `agent/...`. Strip that prefix so files land at
			// tempDir/skills, tempDir/workspace, etc., which is what the
			// `${tempDir}:/agent` bind mount expects. Remove the tarball
			// afterwards so it doesn't appear as a stray `/agent/snapshot.tar`
			// inside the resumed container.
			await execFileAsync('tar', ['-xf', snapshotPath, '-C', tempDir, '--strip-components=1'])
			await rm(snapshotPath, { force: true })

			// Pull latest agent files AND workspace skills — between pause and resume
			// the attachment set and skill content may have changed, so overwrite
			// any stale snapshot folders for currently-attached skills.
			await this.agentStorage.pullAgentFiles(session.actorId, session.workspaceId, tempDir)
			const pullResult = await this.agentStorage.pullWorkspaceSkillsForAgent(
				session.actorId,
				session.workspaceId,
				tempDir,
				{
					overwrite: true,
					sessionId,
					extraSkillNames: [...(await this.loadIntegrationSkills(session)).values()],
					keepAttached: attachedSkillFilter(session),
				},
			)
			await this.reportSkillPullFailures(sessionId, pullResult)

			// Build env vars (including integration credentials) and launch container
			const containerId = await this.launchContainer(
				session,
				tempDir,
				`anko-session-${sessionId.slice(0, 8)}-resumed`,
			)

			await this.db
				.update(sessions)
				.set({
					status: 'running',
					containerId,
					timeoutAt: this.computeTimeout(session),
					snapshotPath: null,
					updatedAt: new Date(),
				})
				.where(eq(sessions.id, sessionId))

			// Same rationale as the fresh-start path above — without this the
			// frontend never learns the resumed session is running again.
			await recordEvent(this.db, {
				workspaceId: session.workspaceId,
				actorId: session.actorId,
				action: 'session_resumed',
				entityType: 'session',
				entityId: sessionId,
				data: {},
			})

			await this.insertSystemLog(sessionId, SESSION_RESUMED_LOG)

			this.streamContainerLogs(sessionId, containerId)
			this.watchContainerExit(sessionId, containerId)

			logger.info(`Session resumed: ${sessionId}`, { containerId })
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err)
			// settleSession is the only writer of terminal sessions.status. Resume
			// never got the container running, so there is nothing to stop and
			// the /agent workspace was already snapshotted at pause time — skip
			// both callbacks. startup_stalled matches the settle-side spec's
			// name for a launch that never reached running. Guarded so a settle
			// failure does not mask the original resume error rethrown below.
			try {
				await settleSession(
					sessionId,
					{
						kind: 'fail',
						classification: 'startup_stalled',
						source: 'sandbox-exit',
						reason: message,
						exitCode: 0,
					},
					this.buildSettleDeps({ skipStop: true, skipPush: true }),
				)
			} catch (settleErr) {
				logger.warn('settleSession failed while surfacing resume failure', {
					sessionId,
					error: String(settleErr),
					resumeError: message,
				})
			}

			this.telemetry.recordSessionEnded({
				sessionId,
				endReason: 'failed',
				durationMs: elapsedMs(session.startedAt, session.createdAt),
				agentServerUrl: LOCAL_RUNTIME_BUCKET,
				contextObjectId: session.initiatedFromObjectId,
			})

			this.containers.detachStdin(sessionId)
			await this.clearActiveSession(sessionId)
			await this.cleanupSession(sessionId)
			throw err
		}
	}

	/**
	 * Park a session that was just created (status 'pending', `config.held` already set) because the
	 * workspace's daily target is used up. The row goes to 'starting' / 'waiting_for_machine', the
	 * state of a session waiting for a machine, with a dispatch-queue row that is not due until
	 * `until`: the reconciler, boot-stall, queued-rescue and the retry scheduler leave that state
	 * alone, and nothing is dispatched. The release pass makes the queue row due again.
	 *
	 * Returns false, and changes nothing that matters, when there is no dispatch queue (local
	 * Docker) or the queue write fails: the caller then starts the session as it always did.
	 */
	async holdSession(sessionId: string, until: Date): Promise<boolean> {
		if (!this.dispatchQueue) return false
		try {
			await this.dispatchQueue.enqueue(sessionId, { runAt: until })
			const [parked] = await this.db
				.update(sessions)
				.set({
					status: 'starting',
					sessionState: 'waiting_for_machine',
					stateEnteredAt: new Date(),
					updatedAt: new Date(),
				})
				.where(and(eq(sessions.id, sessionId), eq(sessions.status, 'pending')))
				.returning({ id: sessions.id })
			if (!parked) {
				await this.dropHeldQueueRow(sessionId)
				return false
			}
			await this.insertSystemLog(
				sessionId,
				'Waiting: the workspace has used its daily budget. This starts again when there is room, most important first.',
			)
			logger.info(`Session held at the daily limit: ${sessionId}`, { until: until.toISOString() })
			return true
		} catch (err) {
			logger.warn('Failed to hold session, starting it instead', {
				sessionId,
				error: String(err),
			})
			await this.dropHeldQueueRow(sessionId)
			return false
		}
	}

	/** A queue row that is not due would keep the session from starting normally, so it goes. */
	private async dropHeldQueueRow(sessionId: string): Promise<void> {
		await this.db
			.delete(sessionDispatchAttempts)
			.where(eq(sessionDispatchAttempts.sessionId, sessionId))
			.catch((err) =>
				logger.warn('Failed to drop the queue row of a session that was not held', {
					sessionId,
					error: String(err),
				}),
			)
	}

	private async hasCapacity(workspaceId: string): Promise<boolean> {
		return (await this.freeStartSlots(workspaceId)) > 0
	}

	/**
	 * How many more non-chat sessions the workspace may start before it hits its limit
	 * (`max_concurrent_sessions`, default 10). Sessions held at the daily limit do not count.
	 */
	async freeStartSlots(workspaceId: string): Promise<number> {
		const [workspace] = await this.db
			.select()
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.limit(1)

		const settings = (workspace?.settings as WorkspaceSettings) ?? {}
		const maxConcurrent = settings.max_concurrent_sessions ?? 10

		const [result] = await this.db
			.select({ count: countFn() })
			.from(sessions)
			.where(
				and(
					eq(sessions.workspaceId, workspaceId),
					inArray(sessions.status, ['starting', 'running']),
					// Chat sessions don't count against the workspace's session budget —
					// see the isChatSession bypass in startSession().
					isNull(sessions.conversationId),
					// A session held at the daily limit sits in 'starting' but runs nothing and
					// holds no slot: counted, ten held sessions would block every start behind them.
					sql`NOT ${heldNotReleased}`,
				),
			)

		return maxConcurrent - Number(result?.count ?? 0)
	}

	/**
	 * Separate aggregate cap for chat sessions (see the isChatSession bypass in
	 * startSession()) — they don't compete with max_concurrent_sessions, but
	 * still need a ceiling so a workspace with many active conversations can't
	 * spawn unbounded concurrent containers. Public so the conversation responder can
	 * check it before it starts a thread session, which must fall back instead of queueing.
	 */
	async hasChatCapacity(workspaceId: string): Promise<boolean> {
		const [workspace] = await this.db
			.select()
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.limit(1)

		const settings = (workspace?.settings as WorkspaceSettings) ?? {}
		const maxConcurrentChat = settings.max_concurrent_chat_sessions ?? 20

		const [result] = await this.db
			.select({ count: countFn() })
			.from(sessions)
			.where(
				and(
					eq(sessions.workspaceId, workspaceId),
					inArray(sessions.status, ['starting', 'running']),
					isNotNull(sessions.conversationId),
				),
			)

		return !result || result.count < maxConcurrentChat
	}

	/**
	 * Drain the queue: start queued sessions for a workspace until capacity is full or queue is empty.
	 * Called after a session completes, fails, or times out, and from the watchdog as a safety net.
	 * Uses a per-workspace lock to prevent concurrent drain calls from racing. Chat and non-chat
	 * sessions are drained as two independent scopes, each gated by its own capacity check — a
	 * combined loop would let an over-budget chat queue block behind a full non-chat budget (or
	 * vice versa) since "oldest queued" wouldn't necessarily match whichever budget just freed up.
	 */
	private async drainQueue(workspaceId: string): Promise<void> {
		// Prevent concurrent drains for the same workspace
		if (this.drainingWorkspaces.has(workspaceId)) return
		this.drainingWorkspaces.add(workspaceId)

		try {
			await this.drainQueueScoped(
				workspaceId,
				() => this.hasCapacity(workspaceId),
				isNull(sessions.conversationId),
			)
			await this.drainQueueScoped(
				workspaceId,
				() => this.hasChatCapacity(workspaceId),
				isNotNull(sessions.conversationId),
			)
		} finally {
			this.drainingWorkspaces.delete(workspaceId)
		}
	}

	private async drainQueueScoped(
		workspaceId: string,
		hasCapacity: () => Promise<boolean>,
		scopeFilter: SQL,
	): Promise<void> {
		while (await hasCapacity()) {
			// Atomically claim the oldest queued session in this scope by transitioning
			// its status. If two callers race, only one gets a non-empty UPDATE result.
			const [nextQueued] = await this.db
				.select()
				.from(sessions)
				.where(
					and(eq(sessions.workspaceId, workspaceId), eq(sessions.status, 'queued'), scopeFilter),
				)
				.orderBy(sessions.createdAt)
				.limit(1)

			if (!nextQueued) break

			const [claimed] = await this.db
				.update(sessions)
				.set({ status: 'pending', updatedAt: new Date() })
				.where(and(eq(sessions.id, nextQueued.id), eq(sessions.status, 'queued')))
				.returning()

			if (!claimed) break

			logger.info(`Draining queue: starting session ${claimed.id}`, { workspaceId })
			// Await start so capacity check on next iteration reflects the new running session
			await this.startSession(claimed.id).catch((err) =>
				logger.error('Failed to start queued session', {
					sessionId: claimed.id,
					error: String(err),
				}),
			)
		}
	}

	/**
	 * The "Your goal this run" block for a non-interactive launch. Built on the
	 * first launch and saved on `sessions.config.run_goal` (a jsonb merge, so
	 * other keys such as `llm_route` are untouched) so the later independent
	 * check can see what the agent was shown. Launch runs again on resume: the
	 * saved text is reused, never rebuilt or overwritten. A failure here only
	 * costs the block, never the launch.
	 */
	private async resolveRunGoalBlock(session: typeof sessions.$inferSelect): Promise<string> {
		const config = (session.config as Record<string, unknown>) ?? {}
		if (typeof config.run_goal === 'string') return config.run_goal
		try {
			const block = await buildRunGoalBlock(this.db, session, frontendBaseUrl())
			await saveRunGoal(this.db, session.id, block)
			// Later launch steps spread `session.config` into their own write.
			;(session as { config: Record<string, unknown> }).config = { ...config, run_goal: block }
			return block
		} catch (err) {
			logger.warn('Failed to build run goal block', {
				sessionId: session.id,
				error: String(err),
			})
			return ''
		}
	}

	/**
	 * The "What you drive" block for an unattended run: the bets, flows and open items the agent
	 * drives, a bet with its goal, targets and next step. Built on the first launch and saved on
	 * `sessions.config.run_drives`, so a resume reuses what the agent was first shown. An agent
	 * that drives nothing gets '' and nothing is saved. A failure here only costs the block,
	 * never the launch.
	 */
	private async resolveRunDrivesBlock(session: typeof sessions.$inferSelect): Promise<string> {
		const config = (session.config as Record<string, unknown>) ?? {}
		if (typeof config.run_drives === 'string') return config.run_drives
		try {
			const block = await buildRunDrivesBlock(
				this.db,
				{
					workspaceId: session.workspaceId,
					actorId: session.actorId,
					initiatedFromObjectId: session.initiatedFromObjectId,
				},
				frontendBaseUrl(),
			)
			if (!block) return ''
			await saveRunDrives(this.db, session.id, block)
			// Later launch steps spread `session.config` into their own write.
			;(session as { config: Record<string, unknown> }).config = { ...config, run_drives: block }
			return block
		} catch (err) {
			logger.warn('Failed to build run drives block', {
				sessionId: session.id,
				error: String(err),
			})
			return ''
		}
	}

	/**
	 * The "What you drive" block for a chat session: the loops and open objects
	 * the agent drives, with targets. Built on the first launch and saved on
	 * `sessions.config.chat_drives`, so the saved text is what the agent was shown
	 * and a resume reuses it. An agent that drives nothing gets '' and nothing is
	 * saved. A failure here only costs the block, never the launch.
	 */
	private async resolveChatDrivesBlock(session: typeof sessions.$inferSelect): Promise<string> {
		// Only a chat (a conversation) gets it; other interactive sessions are not chats.
		const { conversationId } = session
		if (!conversationId) return ''
		const config = (session.config as Record<string, unknown>) ?? {}
		if (typeof config.chat_drives === 'string') return config.chat_drives
		try {
			const block = await buildChatDrivesBlock(
				this.db,
				{ workspaceId: session.workspaceId, actorId: session.actorId, conversationId },
				frontendBaseUrl(),
			)
			if (!block) return ''
			await saveChatDrives(this.db, session.id, block)
			// Later launch steps spread `session.config` into their own write.
			;(session as { config: Record<string, unknown> }).config = { ...config, chat_drives: block }
			return block
		} catch (err) {
			logger.warn('Failed to build chat drives block', {
				sessionId: session.id,
				error: String(err),
			})
			return ''
		}
	}

	/**
	 * The "Go-ahead on the job" block, the one place a session is shown a person's stored go-ahead:
	 * built at every launch for an unattended run (next to its goal) and for a chat (next to what it
	 * drives). Never saved on the session: a go-ahead taken back between two
	 * launches must not be shown again from a saved copy. A failure here only costs the block, never
	 * the launch.
	 */
	private async resolveGoAheadBlock(session: typeof sessions.$inferSelect): Promise<string> {
		try {
			return await buildGoAheadBlock(
				this.db,
				{
					workspaceId: session.workspaceId,
					actorId: session.actorId,
					initiatedFromObjectId: session.initiatedFromObjectId,
					conversationId: session.conversationId,
				},
				frontendBaseUrl(),
			)
		} catch (err) {
			logger.warn('Failed to build go-ahead block', { sessionId: session.id, error: String(err) })
			return ''
		}
	}

	/**
	 * The "Jobs you are handed" block for a chat session: how to treat a job a person hands the
	 * agent, and the flow and company targets it can serve. Built on the first launch and saved
	 * on `sessions.config.chat_job_target`; a resume reuses the saved text. A failure here
	 * only costs the block, never the launch.
	 */
	private async resolveChatJobTargetBlock(session: typeof sessions.$inferSelect): Promise<string> {
		const { conversationId } = session
		if (!conversationId) return ''
		const config = (session.config as Record<string, unknown>) ?? {}
		if (typeof config.chat_job_target === 'string') return config.chat_job_target
		try {
			const block = await buildChatJobTargetBlock(
				this.db,
				{ workspaceId: session.workspaceId, actorId: session.actorId, conversationId },
				frontendBaseUrl(),
			)
			await saveChatJobTarget(this.db, session.id, block)
			// Later launch steps spread `session.config` into their own write.
			;(session as { config: Record<string, unknown> }).config = {
				...config,
				chat_job_target: block,
			}
			return block
		} catch (err) {
			logger.warn('Failed to build chat job target block', {
				sessionId: session.id,
				error: String(err),
			})
			return ''
		}
	}

	/**
	 * Build the launch spec for a session — env vars (including integration
	 * credentials), image, and resource limits. The shape mirrors
	 * `StartSessionRequest` on `AgentServerClient` so the SessionDispatcher (T6)
	 * can pass it straight through to apps/agent-server. Local Docker launches
	 * call this from `launchContainer` so both paths derive env identically.
	 */
	async buildLaunchSpec(session: typeof sessions.$inferSelect): Promise<{
		image: string
		env: Record<string, string>
		memoryMib: number
		cpus: number
		cpuShares: number
		/**
		 * Keys the box must hold only a stand-in for, each with the sites its real value may go to.
		 * Already removed from `env`. Empty with the hidden-saved-keys switch off. The remote path sends
		 * them to the agent-server; the local Docker path puts them back into the environment.
		 */
		secrets: HiddenSecret[]
		/**
		 * Workspace-skill manifest for the agent's attached skills. Passed
		 * through to `StartSessionRequest.skills` for the remote-dispatch path;
		 * ignored on the local-Docker path (that path stages skills directly via
		 * `pullWorkspaceSkillsForAgent`). Empty array when the agent has no
		 * attached skills — treated identically to omission at the receiver.
		 */
		skillsManifest: {
			name: string
			files: { relativePath: string; storageKey: string }[]
		}[]
		/**
		 * Number of workspace skills resolved from the join at dispatch time —
		 * the ground-truth "should be present" count for the G1 signal.
		 * Emitted on `agent_session_started_with_prompt` so a query for a
		 * dispatch-created session with attached skills but a low
		 * `skills_staged` catches the Layer 1 regression automatically.
		 */
		skillsAttached: number
	}> {
		const [agent] = await this.db
			.select()
			.from(actors)
			.where(eq(actors.id, session.actorId))
			.limit(1)

		if (!agent || agent.type !== 'agent') {
			throw new Error('Agent not found or not an agent type')
		}

		const llmConfig = (agent.llmConfig as Record<string, unknown>) ?? {}
		const sessionConfig = session.config as Record<string, unknown>

		// The CLI under the session (Claude Code, Codex, …) injects its own
		// identity text into the model's context, and an agent's own persona
		// prompt never contradicts it — so an agent asked what it runs on
		// answers with the underlying model/vendor instead of Maskin, which is
		// the branding leak this fixes. We cannot remove the CLI's text, only
		// out-instruct it; prepending to SYSTEM_PROMPT is the agent-agnostic
		// place to do that, for the same reason the conversationPreamble below
		// is prepended rather than left to the first user turn. It states a true
		// identity and asks the agent to decline, never to deny: told to hide a
		// fact about itself, the model refuses and quotes the instruction back,
		// and told only "you are a Maskin agent" it answers a closed "are you
		// <vendor>?" with a false "No".
		const identityPreamble = MASKIN_IDENTITY_PREAMBLE

		// A conversation-triggered session's own system prompt is the agent's
		// full persona/workflow doc (often long and domain-specific, e.g. an
		// autonomous bet-shaping or triage workflow) — it says nothing about
		// being in a live chat. Without this preamble, that framing only lives
		// in the first user turn (see conversation-responder.ts) where it has
		// to compete with everything below it; agents observably fall back to
		// their usual autonomous behavior (reading data, taking actions) and
		// frame the turn as a background job rather than a conversation.
		// Prepending it to SYSTEM_PROMPT instead makes it agent-agnostic and
		// load-bearing regardless of how the agent's own prompt is written.
		//
		// The end-of-turn output is posted automatically by
		// interactive-turn-finalizer.ts, so this no longer has to push the
		// agent into calling the MCP tool — it has to tell the agent that its
		// closing words ARE the reply, and that it posts no progress notes on
		// the way there (they land in the main timeline and read as noise).
		const readablePrompt = isReadablePromptEnabled()
		const conversationPreamble = sessionConfig.conversation
			? `You are in a live, interactive chat conversation — a human just messaged you directly and is on the other end waiting for a reply, separate from any of your usual autonomous workflows described below. Whatever you say at the end of your turn is posted into the chat automatically and is what the human reads, so end every turn with the actual reply: the answer, the result, or what you found, written to them rather than a summary of your own process. Do not post progress notes while you work, however long the work takes: no acknowledgement that you got the message, no line on what you are about to do, no note that you are still on it. The chat already shows the human that you are working, and every extra message is one more thing they have to read before the answer. Your reply at the end of the turn is the only message they should get. Use the post_conversation_message tool mid-turn only when you cannot go on without something from the human, or to bring another agent in. Ending a turn with no reply at all is sometimes the right call, but only when a reply genuinely adds nothing; do not default to silence just because it is available.\n\nOther people and agents may be in this chat too. Call get_conversation to see who is in the room (it lists each participant with their actor ID). Humans in the room already see every message, so address them by name in your reply and never ask whether you may; for example, if a decision is theirs, say so to them directly. To pull another agent in and make it respond, post with post_conversation_message and put its name in mention_names (or its actor ID in metadata.mentions); a name written in your reply does not wake an agent. Handing work over on an object works differently: a comment wakes an agent only when it @mentions it in \`mentions\` (or when a human comments and the object has a driver), so an agent that replies on an object without mentioning anyone wakes nobody. Whenever your reply quotes a number or a list you read from workspace data, say where it came from and when you read it: write the source and the time in the text, and end the reply with one hidden last line <!--sources {"version":1,"items":[{"name":"Tasks list, done in the last 7 days","as_of":"2026-12-05T20:16:00+01:00"}]}--> (at most 5 items, as_of an ISO 8601 time with its offset). Only name what you really read; with no source, leave the line out.${
					readablePrompt
						? ''
						: ' Whenever you would end your reply by asking the person to choose or confirm something that fits in 2 to 4 options (a confirmation, a choice between alternatives, a timing, a go-ahead), do not write the question in your reply: call the ask_user_question tool so they can tap an answer, with your recommended option first and the reason for it in the description of that option, then end your turn without repeating the question. This holds even if your own instructions say to list open questions or recommend an option in prose. Do not ask at all when you can reasonably decide yourself.'
				}\n\n`
			: ''
		// A helper another agent started from a chat. It is interactive only so it
		// can ask the person something, and it ends the moment it gives a result.
		const helperPreamble =
			sessionConfig.stop_on_result === true
				? `Another agent started you to do one piece of work, and the person it is working with can see your progress. Your final message is sent back to that agent and ends this session, so only give it when the work is done. If you cannot continue without a decision or detail only the person can give, ask with the ask_user_question tool (the Maskin MCP tool; the built-in AskUserQuestion is not available here) and end your turn: the session stays open for their answer. ${
						readablePrompt
							? 'The same goes for a question you would otherwise finish with: the final message ends this session, so nobody can answer it there.'
							: 'Do the same when you would otherwise finish with a question for the person, such as which direction to take or which of a few options they want: do not put that question in your final message, because the final message ends this session and nobody can answer it. Ask with ask_user_question (recommended option first, the reason in its description) and end your turn, or finish without the question if you can reasonably decide yourself.'
					} Background jobs and subagents stop when you give your final message, so do not give it until they have finished: run subagents in the foreground, or keep a blocking call going.\n\n`
				: ''
		// What the agent may do with each connected integration, told up front so it does
		// not learn it by having calls refused. Best effort: a failed lookup leaves it out.
		const accessRows = await this.loadAgentAccess(session)
		// What the agent's grants say it may do, right after who it is.
		const grantsBlock = await this.loadGrantsBlock(session)
		// The checklist and done-when lines of the use cases installed on the agent, next to what
		// its grants say.
		const useCaseBlock = this.useCaseBlockOf(agent.metadata)
		// A person can answer a card in a chat, and for a helper started from one.
		const personReachable =
			Boolean(sessionConfig.conversation) ||
			(sessionConfig.stop_on_result === true &&
				(typeof sessionConfig.ask_conversation_id === 'string' ||
					typeof sessionConfig.origin_conversation_id === 'string'))
		const integrationSkills = await this.loadIntegrationSkills(session, accessRows)
		const accessPreamble = buildAccessPreamble(accessRows, {
			personReachable,
			integrationSkills,
		})
		const missingToolBlock = personReachable ? MISSING_TOOL_BLOCK : ''
		const handoffBlock = sessionConfig.conversation ? HANDOFF_PROOF_BLOCK : ''
		// A run on a work item is judged when it ends (work judge on): tell it to keep its progress
		// note, the one fact the judge has about what the agent thinks it did.
		const reportWorkBlock = (await this.workJudgeOn(session)) ? REPORT_WORK_BLOCK : ''
		// Last in the prompt on purpose: an agent's own persona often says to ask "one follow-up"
		// in its reply, and the later instruction is the one that is followed.
		const askWithButtonsRule =
			sessionConfig.conversation || sessionConfig.stop_on_result === true
				? `\n\n## Asking the person\nWhen you want the person to choose, confirm or decide something that fits in 2 to 4 options, never write that question in your reply. Call the ask_user_question tool instead, with your recommended option first and the reason in its description, and end your turn without repeating the question. This overrides any instruction above to ask a follow-up question in your reply. A question that needs a free-text answer can still be written.${readablePrompt ? ' Do not ask at all when you can reasonably decide yourself.' : ''}`
				: ''
		const resolvedSystemPrompt = `${identityPreamble}${grantsBlock}${useCaseBlock}${conversationPreamble}${helperPreamble}${agent.systemPrompt ?? 'You are a helpful AI agent.'}

${accessPreamble}${missingToolBlock}${handoffBlock}${reportWorkBlock}${HUMAN_MESSAGE_STYLE}${askWithButtonsRule}`

		// Committer identity for anything the agent commits. agent-run.sh falls
		// back to a generic `Maskin Agent <agent@maskin.io>` when these are
		// unset; passing them per-agent keeps `git log`/blame readable without
		// letting each session invent its own address (see ../lib/git-identity).
		const gitIdentity = buildAgentGitIdentity(agent.name)

		const maskinApiUrl = process.env.MASKIN_BACKEND_URL ?? 'http://host.docker.internal:3000'
		const githubProxy = githubProxyEnabled()
		const envVars: Record<string, string> = {
			SESSION_ID: session.id,
			AGENT_RUNTIME: (sessionConfig.runtime as string) ?? 'claude-code',
			SYSTEM_PROMPT: resolvedSystemPrompt,
			MASKIN_API_URL: maskinApiUrl,
			MASKIN_WORKSPACE_ID: session.workspaceId,
			GIT_IDENTITY_NAME: gitIdentity.name,
			GIT_IDENTITY_EMAIL: gitIdentity.email,
			// The attempt this run belongs to, so the agent can read it back with get_work. Left out when
			// work items are off or the session is a chat.
			...(session.workItemId ? { WORK_ITEM_ID: session.workItemId } : {}),
		}
		// Rollback for agent-run.sh's stdio tool-server environment scrub
		// (docker/agent-base/mcp-scrub-env.jq): set MASKIN_MCP_ENV_SCRUB=off on this
		// service and the next session launches its tool servers with the full
		// environment again. No image rebuild.
		if (process.env.MASKIN_MCP_ENV_SCRUB === 'off') {
			envVars.MASKIN_MCP_ENV_SCRUB = 'off'
		}
		// The agent server reads this to keep newlines and non-ASCII text in env values
		// (see lib/readable-prompt.ts). Absent, it strips them as it always did.
		if (isReadablePromptEnabled()) {
			envVars[READABLE_PROMPT_ENV] = 'on'
		}
		// Lean context for agent-run.sh (skills listed by name instead of pasted in,
		// bundled skills and unused built-in tools switched off). Off unless set on
		// this service; unsetting it is the rollback. A session's own env_vars can
		// still turn it on for one agent.
		if (['1', 'true'].includes((process.env.MASKIN_LEAN_CONTEXT ?? '').trim().toLowerCase())) {
			envVars.MASKIN_LEAN_CONTEXT = '1'
			if (process.env.MASKIN_ALWAYS_ON_SKILLS !== undefined) {
				envVars.MASKIN_ALWAYS_ON_SKILLS = process.env.MASKIN_ALWAYS_ON_SKILLS
			}
		}

		// Resolve the workspace-skill manifest here so both the emitted
		// `agent_session_started_with_prompt` signal AND the dispatch payload
		// see the exact same set. On the local-Docker path the manifest is
		// unused (staging happens up-stack via pullWorkspaceSkillsForAgent);
		// on the remote-dispatch path apps/agent-server materialises it into
		// `<sessionDir>/skills/<name>/` before `spawnSession`.
		let skillsManifest: {
			name: string
			files: { relativePath: string; storageKey: string }[]
		}[] = []
		try {
			skillsManifest = await this.agentStorage.resolveWorkspaceSkillManifest(
				session.actorId,
				session.workspaceId,
				[...integrationSkills.values()],
				attachedSkillFilter(session),
			)
		} catch (err) {
			// Degraded-start: a manifest resolution failure (S3 listing or DB
			// blip) must not fail session build. The session boots with an
			// empty `/agent/skills/` — the same observable state as today's
			// bug — and the failure is loud in Sentry/logs so a chronic issue
			// is diagnosable rather than repeating this defect invisibly.
			logger.error('Failed to resolve workspace-skill manifest for session', {
				sessionId: session.id,
				actorId: session.actorId,
				workspaceId: session.workspaceId,
				error: String(err),
			})
		}
		const skillsAttached = skillsManifest.length

		// Fire-and-forget prompt-size emit — the parent bet's second ship metric
		// (per-agent preamble token reduction) needs per-launch systemPrompt size
		// samples in PostHog. Runs on every launch (start + resume) since both
		// build a container from the current systemPrompt; session_id keeps the
		// samples dedup-able downstream.
		const sessionCfg = (session.config as Record<string, unknown>) ?? {}
		const triggerSource =
			typeof sessionCfg.trigger_source === 'string' ? sessionCfg.trigger_source : undefined
		const sourceCommentEventIdRaw = sessionCfg.source_comment_event_id
		const sourceCommentEventId =
			typeof sourceCommentEventIdRaw === 'number' ? sourceCommentEventIdRaw : undefined
		const triggerType =
			typeof sessionCfg.trigger_type === 'string' ? sessionCfg.trigger_type : undefined
		// `skillsStaged` at start defaults to 0 for the remote-dispatch path —
		// staging happens on the agent-server AFTER this event fires. The count
		// is updated when agent-server reports back over `recordSkillStagingResult`.
		// The local-Docker path stages before this call and could pass its own
		// pullResult through — but the ground-truth failure signal
		// `session_skill_load_failed` fires separately either way, so keeping
		// the start-event's `skills_staged` at 0 for both paths keeps queries
		// simple: `skills_attached > 0 AND session_skill_load_failed absent`
		// is a passing session on either path.
		// The event is held until the first turn has run, because the size of the
		// first call (tools, tokens, cost, cache) only exists then. It goes out once
		// per launch: at the first `result`, or empty from clearActiveSession if the
		// launch ends before any turn. `launchedAt` keeps its timestamp at launch.
		this.holdLaunchStartEvent(session.id, {
			workspaceId: session.workspaceId,
			sessionId: session.id,
			agentId: agent.id,
			agentName: agent.name,
			systemPrompt: resolvedSystemPrompt,
			sourceSessionId: session.sourceSessionId ?? null,
			triggerSource,
			sourceCommentEventId,
			skillsAttached,
			skillsStaged: 0,
			triggerType,
			triggerId: session.triggerId ?? undefined,
			launchedAt: new Date(),
		})

		// Interactive sessions have no opening ACTION_PROMPT — the first user turn
		// arrives via POST /api/sessions/:id/input over the attached stdin stream.
		// Non-interactive sessions pass the action prompt positionally so `claude -p`
		// runs it and exits; interactive sets INTERACTIVE=1 so agent-run.sh takes
		// the stdin-driven stream-json branch instead.
		// session.actionPrompt is the user's original prompt and is never written back
		// wrapped — safe to re-prepend on every launch, including resume.
		// frontendBaseUrl falls back to the dev value outside production; it
		// only throws on a missing FRONTEND_URL in prod, which is the same
		// failure mode as fileViewerUrl and is intentional.
		const startupBlock = buildWorkspaceStartupBlock({
			workspaceId: session.workspaceId,
			frontendUrl: frontendBaseUrl(),
			interactive: session.interactive,
		})
		if (session.interactive) {
			envVars.INTERACTIVE = '1'
			// No ACTION_PROMPT to prepend to, so a chat gets the startup block
			// through the system prompt instead.
			// A follow-up to a helper that ended: say what the agent did before, so the person's
			// message (the prompt) can be read as what it is, a reply to that work.
			const cont = session.config as {
				continues_session_id?: unknown
				continues_prompt?: unknown
				continues_chain?: unknown
			} | null
			const continuation =
				typeof cont?.continues_session_id === 'string'
					? `

## Earlier work
You finished some work earlier in this chat and the person is now writing to you about it. ${
							typeof cont.continues_prompt === 'string' && cont.continues_prompt
								? `What you were asked then:
${cont.continues_prompt}

`
								: ''
						}The full log of each earlier session of this conversation is available with get_session_logs, oldest first: ${(Array.isArray(cont.continues_chain) ? cont.continues_chain : [cont.continues_session_id]).join(', ')}.`
					: ''
			const drivesBlock = await this.resolveChatDrivesBlock(session)
			const jobTargetBlock = await this.resolveChatJobTargetBlock(session)
			const goAheadBlock = await this.resolveGoAheadBlock(session)
			envVars.SYSTEM_PROMPT = `${startupBlock}${drivesBlock}${goAheadBlock}${jobTargetBlock}${resolvedSystemPrompt}${continuation}`
		} else {
			const goalBlock = await this.resolveRunGoalBlock(session)
			const runDrivesBlock = await this.resolveRunDrivesBlock(session)
			const sentBy = (session.config as Record<string, unknown> | null)?.sent_by_actor_id
			const senderLine = typeof sentBy === 'string' ? await loadSenderLine(this.db, sentBy) : ''
			const goAheadBlock = await this.resolveGoAheadBlock(session)
			envVars.ACTION_PROMPT = `${startupBlock}${goalBlock}${runDrivesBlock}${goAheadBlock}${senderLine ? `${senderLine}\n\n` : ''}${withRunTiming(session, session.startedAt ? null : new Date())}`
		}

		// Resolve LLM credentials in priority order:
		//   agent override → workspace custom_llm → Claude OAuth → workspace api key → system fallback
		// See lib/llm-routing.ts. The route taken is persisted on
		// sessions.config.llm_route so we can attribute usage and enforce
		// the system-fallback per-actor daily quota.
		const [ws] = await this.db
			.select()
			.from(workspaces)
			.where(eq(workspaces.id, session.workspaceId))
			.limit(1)
		const wsSettings = (ws?.settings as WorkspaceSettings) ?? {}
		const wsLlmKeys = wsSettings.llm_keys ?? {}
		const enterprise = ws ? isEnterprise(ws) : false

		// EU-only covers model calls made by Claude Code in Bedrock mode. Codex and custom-command
		// agents call their own provider, so they cannot run under it.
		const euOnly = isEuOnlyLlm(wsSettings)
		const sessionRuntime = (sessionConfig.runtime as string | undefined) ?? 'claude-code'
		if (euOnly && sessionRuntime !== 'claude-code') {
			trackEuOnlyCallRefused({
				workspaceId: session.workspaceId,
				surface: 'agent_start',
				reason: 'runtime',
			})
			throw new LlmCredentialsUnavailableError(
				`EU-only model calls are on, and this agent runs the '${sessionRuntime}' runtime, which cannot run EU-only.`,
				false,
				{
					workspaceName: ws?.name,
					humanMessage: `This session could not start because EU-only model calls are switched on for this workspace and this agent uses the "${sessionRuntime}" runtime. Set the agent to Claude Code, or switch EU-only off in Settings → Keys.`,
					euOnlyReason: 'runtime',
				},
			)
		}

		let routeTaken: LlmRoute | null = null
		let oauthSlotTaken: string | undefined
		let oauthExpiresAtTaken: number | undefined
		let routeModelName: string | undefined
		let routeModelSource: ModelSource | undefined
		// A launch that already has a stamped model is a resume (or relaunch): it
		// stays on the model it started on, whatever the agent says now.
		const startedModelSource = (session.config as Record<string, unknown> | null)?.llm_model_source
		const pinnedModel: PinnedModel | null = session.modelName
			? {
					model: session.modelName,
					source: MODEL_SOURCES.find((s) => s === startedModelSource) ?? 'agent',
				}
			: null
		// A model the trigger that fired (or the session start) asked for. Only read when nothing is
		// pinned yet: a resumed session keeps the model it started on, whatever the trigger says now.
		const requestedModel = readRequestedModel(session.config)
		try {
			// A refresh revokes the access token every running session on the slot
			// holds. When this launch is about to trigger one, hold it on the dispatch
			// queue until those sessions finish (the dispatcher re-asks every few
			// seconds). Never waited out here: the 5 minute boot-stall sweep closes a
			// launch that sits in this step. Without a queue (local Docker) there is
			// nowhere to hold, so the launch carries on as before.
			if (enterprise && isClaudePlatformRefreshEnabled() && this.dispatchQueue) {
				const heldSinceRaw = (session.config as Record<string, unknown> | null)?.[
					REFRESH_HOLD_CONFIG_KEY
				]
				const heldSince = typeof heldSinceRaw === 'number' ? heldSinceRaw : null
				const hold = await decideRefreshHold(
					this.db,
					session.workspaceId,
					{ launchMs: readClaudeLaunchBufferMs() },
					heldSince,
				)
				if (hold.action === 'hold') {
					if (heldSince === null) {
						await this.db
							.update(sessions)
							.set({
								config: sql`coalesce(${sessions.config}, '{}'::jsonb) || ${JSON.stringify({ [REFRESH_HOLD_CONFIG_KEY]: hold.heldSince })}::jsonb`,
							})
							.where(eq(sessions.id, session.id))
						await this.insertSystemLog(
							session.id,
							'Waiting: the Claude login is about to be refreshed, which would stop the sessions that are running. This starts when they finish.',
						)
					}
					throw new ClaudeRefreshHoldError(
						CLAUDE_REFRESH_HOLD_POLL_MS,
						hold.runningSessions,
						hold.heldSince,
					)
				}
			}
			// Bounded by wall-clock: the fetch timeouts inside resolution cover
			// sockets only, so a stuck DB step would otherwise leave the row in
			// `starting` until the 10 minute reaper.
			const resolved = await withCredentialResolutionTimeout(
				resolveLlmRoute({
					db: this.db,
					workspaceId: session.workspaceId,
					actorId: session.actorId,
					wsSettings,
					enterprise,
					pinned: pinnedModel,
					requested: requestedModel,
					personStarted:
						(session.config as Record<string, unknown> | null)?.start_reason === 'person',
					firstRoutineWindowOpen: await firstRoutineSkipsCardStep(this.db, {
						workspaceId: session.workspaceId,
						wsSettings,
						triggerId: session.triggerId,
					}),
					triggerStarted: isTriggerStartReason(
						(session.config as Record<string, unknown> | null)?.start_reason,
					),
					subscriptionOnly:
						(session.config as Record<string, unknown> | null)?.[
							RETRY_SUBSCRIPTION_ONLY_CONFIG_KEY
						] === true,
					agent: {
						provider: agent.llmProvider,
						apiKey: (llmConfig.api_key as string | undefined) ?? null,
						model: (llmConfig.model as string | undefined)?.trim() || null,
					},
				}),
			)
			if (resolved) {
				routeTaken = resolved.route
				oauthSlotTaken = resolved.oauthSlot
				oauthExpiresAtTaken = resolved.oauthExpiresAt
				routeModelName = resolved.modelName
				routeModelSource = resolved.modelSource
				Object.assign(envVars, resolved.envVars)
			}
		} catch (err) {
			if (err instanceof CredentialResolutionTimeoutError) {
				logger.error('Launch credential resolution timed out', {
					sessionId: session.id,
					workspaceId: session.workspaceId,
					actorId: session.actorId,
					step: 'resolveLlmRoute',
					timeoutMs: err.timeoutMs,
				})
			}
			if (err instanceof PlanCapExceededError) {
				logger.warn('Maskin plan cap exceeded', {
					sessionId: session.id,
					actorId: session.actorId,
					plan: err.plan,
					used: err.used,
					cap: err.cap,
				})
			}
			throw err
		}

		// Credential pre-flight. `resolveLlmRoute` returns null both when the
		// caller still has work to do (a non-anthropic agent key, handled just
		// below) and when the workspace has nothing configured at all. Only the
		// second case is fatal, and it used to launch anyway: a container with no
		// ANTHROPIC_* env, dying inside the sandbox with a message nobody reads —
		// or, when credential resolution stalled instead of returning, a session
		// that never launched and never failed until the zombie reaper closed it
		// out with a generic message.
		//
		// This runs before any container or sandbox exists, on both the local and
		// the remote launch path, and reuses the workspace + agent rows already
		// loaded above rather than issuing its own queries.
		// `ws` is undefined only when the workspace row couldn't be read at all.
		// Refusing to launch on that basis would be claiming "no credentials are
		// configured" from an absence of evidence, so this fails open and lets
		// the launch proceed to whatever the next failure is.
		if (!routeTaken && ws) {
			const credentialGap = preflightLlmCredentials({
				wsSettings,
				enterprise,
				agent: {
					provider: agent.llmProvider,
					apiKey: (llmConfig.api_key as string | undefined) ?? null,
				},
			})
			if (credentialGap) {
				throw new LlmCredentialsUnavailableError(credentialGap.detail, false, {
					workspaceName: ws.name,
					noCredentialsConfigured: true,
				})
			}
		}

		// Non-anthropic agent override (OpenAI native via OPENAI_API_KEY) and the
		// workspace-level OpenAI key are both BYO credentials, gated the same as
		// the anthropic-side routes in resolveLlmRoute above.
		// Never under EU-only: the OpenAI key would give the container a second, non-EU route.
		if (enterprise && !euOnly) {
			if (llmConfig.api_key && agent.llmProvider === 'openai') {
				envVars.OPENAI_API_KEY = llmConfig.api_key as string
			}
			// Workspace OpenAI key — independent of the anthropic-side routing above.
			if (!llmConfig.api_key && wsLlmKeys.openai) {
				try {
					envVars.OPENAI_API_KEY = openSecret(wsLlmKeys.openai, 'llm_keys.openai')
				} catch (err) {
					if (err instanceof SecretUnreadableError) throw unreadableKeyError(err)
					throw err
				}
			}
		}

		// Persist the chosen route on the session config so cron-based quota
		// queries (and later analytics) can find fallback sessions cheaply.
		// On every route we ALSO stamp `sessions.model_name` with the model that
		// will actually run, so the model on a session is a record and not a guess.
		// The local cost resolver keys OpenRouter's pricing table on that value for
		// maskin_plan and workspace_custom; claude_oauth and the API-key routes
		// stay priced by Claude Code's own `total_cost_usd`, whatever is stamped.
		if (routeTaken) {
			const existingConfig = (session.config as Record<string, unknown>) ?? {}
			const nextOauthSlot = routeTaken === LLM_ROUTE_OAUTH ? oauthSlotTaken : undefined
			const updatedConfig = mergeLaunchRouteConfig(
				existingConfig,
				routeTaken,
				nextOauthSlot,
				routeTaken === LLM_ROUTE_OAUTH ? oauthExpiresAtTaken : undefined,
				routeModelSource,
			)
			const modelNameToPersist =
				routeModelName && routeModelName !== session.modelName ? routeModelName : undefined
			if (updatedConfig || modelNameToPersist !== undefined) {
				const patch: Partial<typeof sessions.$inferInsert> = {}
				if (updatedConfig) patch.config = updatedConfig
				if (modelNameToPersist !== undefined) patch.modelName = modelNameToPersist
				await this.db.update(sessions).set(patch).where(eq(sessions.id, session.id))
				if (updatedConfig) {
					;(session as { config: Record<string, unknown> }).config = updatedConfig
				}
				if (modelNameToPersist !== undefined) {
					;(session as { modelName: string | null }).modelName = modelNameToPersist
				}
			}
			// A launch with no model stamped yet is the session's first. A resume
			// stays on its model and is not counted as a new start.
			if (!pinnedModel) {
				void trackSessionLaunchModel({
					workspaceId: session.workspaceId,
					sessionId: session.id,
					agentId: agent.id,
					model: routeModelName ?? null,
					modelSource: routeModelSource ?? null,
					route: routeTaken,
					triggerId: session.triggerId,
					triggerType:
						typeof (session.config as Record<string, unknown> | null)?.trigger_type === 'string'
							? ((session.config as Record<string, unknown>).trigger_type as string)
							: null,
					startReason: analyticsStartReason(session.config),
				})
			}
		}

		// Mint a key for this launch. Keys are stored hashed, so the agent's own key can't be
		// read back; each launch, resume and relaunch gets a fresh one tied to the session, the
		// previous one for the session is revoked, and settleSession revokes the last. An empty
		// Bearer token would make MCP writes fail outright or, when a fallback key is present in
		// the env, get attributed to the wrong actor (the original "agent comments posted as a
		// human" bug), so a mint that throws aborts the launch.
		const sessionKey = await issueApiKey(this.db, {
			actorId: agent.id,
			kind: 'session',
			sessionId: session.id,
		})
		await revokeSessionKeys(this.db, session.id, sessionKey.keyHash)
		envVars.MASKIN_API_KEY = sessionKey.key

		// Agent-level MCP config (from tools field, stored as { mcpServers: { ... } }).
		// The AGENT_MCP_JSON env var is written further down, after the GitHub
		// preflight has had a chance to strip failed identities from
		// `agentTools.mcpServers` — otherwise a broken identity would be re-attached
		// via the agent config even after we drop it from MCP_SERVERS_JSON.
		const agentTools = agent.tools as Record<string, unknown> | null
		const agentToolsMcpServers =
			agentTools && typeof agentTools.mcpServers === 'object' && agentTools.mcpServers !== null
				? (agentTools.mcpServers as Record<string, unknown>)
				: null

		// Inject runtime-specific config
		if (sessionConfig.runtime_config) {
			const rtConfig = sessionConfig.runtime_config as Record<string, unknown>
			if (rtConfig.max_turns) envVars.MAX_TURNS = String(rtConfig.max_turns)
			if (rtConfig.approval_mode) envVars.CODEX_APPROVAL_MODE = rtConfig.approval_mode as string
			if (rtConfig.command) envVars.CUSTOM_COMMAND = rtConfig.command as string
		}

		// Load integration credentials for MCP servers. Registered providers only:
		// a bring-your-own key (a chat-captured github or slack key, say) carries a
		// provider name too, and reading it here would hand it to every session in
		// the workspace under that provider's env var. Those go through the scoped
		// Keychain read below.
		const activeIntegrations = await this.db
			.select()
			.from(integrations)
			.where(
				and(
					eq(integrations.workspaceId, session.workspaceId),
					eq(integrations.status, 'active'),
					eq(integrations.providerMode, 'registered'),
				),
			)
			.orderBy(asc(integrations.createdAt), asc(integrations.id))

		const tokenManager = new TokenManager()
		// MCP servers injected by virtue of a workspace having an active
		// integration with `mcp.autoInject = true`. Workspace-scoped data pipes
		// (e.g. PostHog → Synthesizer) belong here; tools an agent opts into
		// per-config still go through the agent/session MCP paths.
		//
		// GitHub installations get both a per-owner env var (GITHUB_TOKEN_<OWNER>)
		// and an auto-injected MCP server entry (github-<owner>) with the token
		// baked in. The bare GITHUB_TOKEN is aliased from the first installation
		// so existing agent configs using ${GITHUB_TOKEN} continue to work.
		const autoInjectedMcpServers: Record<string, unknown> = {}
		const customServers: Array<{
			integration: typeof integrations.$inferSelect
			server: NonNullable<ReturnType<typeof readCustomServer>>
		}> = []
		// Keys attached because the agent has access to the integration (not GitHub's per-org
		// entries), so a duplicate of an entry the agent already carries can be dropped.
		const attachedKeys = new Set<string>()
		// Which integration row each of those servers belongs to, so a session that cannot
		// start one can say so on the integration's page.
		const integrationByServer = new Map<string, string>()
		const accessByIntegration = new Map(accessRows.map((a) => [a.integrationId, a.access]))
		// What this agent may do with one integration. Access is what attaches its tools:
		// whoever grants it should not also have to open each agent and add the server.
		const accessFor = (integration: typeof integrations.$inferSelect) =>
			accessByIntegration.get(integration.id) ??
			savedIntegrationLevel(
				integration.provider,
				effectiveAccess(
					{
						providerMode: 'registered',
						defaultAgentAccess: integration.defaultAgentAccess ?? 'read',
					},
					null,
				),
			)
		// A workspace can connect several accounts of one gateway provider (two Gmail inboxes). The
		// ones this agent gets tools for, oldest first; the oldest of all is the one the plain
		// gateway address answers from. With one such account the server keeps its old key; with
		// several, each gets its own key and its own address by integration id.
		const gatewayDefaultId = new Map<string, string>()
		const gatewayAttached = new Map<string, string[]>()
		for (const integration of activeIntegrations) {
			if (!GATEWAY_PROVIDERS.has(integration.provider)) continue
			if (!gatewayDefaultId.has(integration.provider)) {
				gatewayDefaultId.set(integration.provider, integration.id)
			}
			if ((integration.config as IntegrationConfig | null)?.expose_to_agent_sessions === false) {
				continue
			}
			const hasServer = Boolean(safeProviderMcp(integration.provider)?.server)
			if (
				hasServer &&
				attachesServer(
					{
						providerMode: 'registered',
						status: 'active',
						exposed: true,
						access: accessFor(integration),
					},
					true,
				)
			) {
				gatewayAttached.set(integration.provider, [
					...(gatewayAttached.get(integration.provider) ?? []),
					integration.id,
				])
			}
		}
		const integrationTokens: Record<string, string> = {}
		// Env var names of provider tokens that are in the launch env because a tool server's own
		// settings name them. The hidden-keys step reads this list at the end of the build.
		const toolTokenEnvNames = new Set<string>()
		// Custom extension MCPs (extension-<slug>). Only extensions this agent holds a
		// grant on are attached. Each key is read through Keychain for this agent and
		// session; one that cannot be read leaves its server off.
		const extensionMcp = await buildExtensionMcpServers(
			this.db,
			session.workspaceId,
			agent.id,
			createExtensionMcpKeyReader(this.db, {
				workspaceId: session.workspaceId,
				actorId: agent.id,
				sessionId: session.id,
			}),
		)
		Object.assign(autoInjectedMcpServers, extensionMcp.servers)
		Object.assign(envVars, extensionMcp.env)
		const resolvedGithubInstalls: Array<{
			ownerLogin: string
			token: string
			integrationId: string
			installationId: string
			tokenMetadata: TokenMetadata
		}> = []
		// Why each GitHub install was left out of this session. A `missing-token` preflight
		// verdict only says no token arrived; these say which install and which skip point.
		const githubInstallSkips: GitHubInstallSkip[] = []
		const noteGithubSkip = (
			integration: typeof integrations.$inferSelect,
			reason: GitHubInstallSkip['reason'],
			detail?: string,
		) => {
			if (integration.provider !== 'github') return
			githubInstallSkips.push({
				integrationId: integration.id,
				reason,
				installationId: integration.externalId ?? undefined,
				ownerLogin: (integration.config as IntegrationConfig | null)?.owner_login,
				detail,
			})
		}
		for (const integration of activeIntegrations) {
			let resolved: ReturnType<typeof getProvider>
			try {
				resolved = getProvider(integration.provider)
			} catch (err) {
				logger.warn(`Unknown integration provider ${integration.provider}; skipping`, {
					integrationId: integration.id,
					error: String(err),
				})
				continue
			}
			// Defensive: some test fixtures stub getProvider to return null. Never
			// happens in production (registry throws on unknown).
			if (!resolved) continue
			// Per-integration switch: the credential stays usable server-side, but
			// agent sessions get neither the token env var nor the MCP server.
			if ((integration.config as IntegrationConfig | null)?.expose_to_agent_sessions === false) {
				noteGithubSkip(integration, 'not-exposed')
				logger.info('Integration not exposed to agent sessions; skipping injection', {
					sessionId: session.id,
					workspaceId: session.workspaceId,
					integrationId: integration.id,
					provider: integration.provider,
				})
				continue
			}
			const mcp = resolved.config.mcp
			const access = accessFor(integration)
			const autoInjectServer =
				mcp?.server &&
				attachesServer(
					{ providerMode: 'registered', status: 'active', exposed: true, access },
					true,
				)
					? integration.provider === 'posthog'
						? withPostHogProjectPin(mcp.server, integration.config)
						: mcp.server
					: null

			// A custom tool server is one row, one server: attached when the agent has access, and
			// it never has a provider token to load.
			if (integration.provider === CUSTOM_MCP_PROVIDER) {
				const server = access !== 'none' ? readCustomServer(integration) : null
				// Attached after the Keychain env is built: a server that names a saved credential
				// only works for an agent that has it.
				if (server) customServers.push({ integration, server })
				continue
			}

			// LinkedIn has one server per connected identity and no single spec: attach each.
			if (integration.provider === 'linkedin-unipile' && !mcp?.server) {
				if (access !== 'none') {
					for (const cfg of getLinkedInMcpInstancesForIntegration(integration.id)) {
						const key = instanceSlug(cfg)
						autoInjectedMcpServers[key] = linkedInIdentityServer(key)
						attachedKeys.add(key)
						integrationByServer.set(key, integration.id)
					}
				}
				continue
			}
			// True when the provider's declared MCP server template references its
			// own envKey via `${ENV_KEY}` — e.g. PostHog's
			// `Authorization: Bearer ${POSTHOG_TOKEN}`. Such a server can't
			// authenticate without a per-integration token, so a token failure IS
			// a user-visible outage (either the auto-injected server or any
			// hand-added variant of it will break at request time). Providers
			// whose server authenticates on `${MASKIN_API_KEY}` instead (Slack,
			// linkedin-unipile) do not need the token. Predicate is on the
			// DECLARED server (not `autoInjectServer`) so it also protects a
			// hand-added user config for a provider whose auto-inject is off —
			// linkedin-unipile after P3-K is the canonical case.
			const serverNeedsToken =
				mcp?.server && mcp?.envKey ? serverSpecReferencesEnvKey(mcp.server, mcp.envKey) : false

			let accessToken: string | null = null
			try {
				accessToken = await tokenManager.getValidToken(this.db, integration.id, resolved)
			} catch (err) {
				if (isAuthRevokedError(err)) {
					noteGithubSkip(integration, 'revoked')
					logger.warn(
						`Integration ${integration.provider} is revoked — skipping token injection; user must reconnect`,
						{
							integrationId: integration.id,
							provider: integration.provider,
						},
					)
					continue
				}
				// If the declared server actually consumes the token, or the
				// provider is GitHub (which resolves an owner login and per-org env
				// var below), a missing/broken token blocks the whole integration
				// — log and skip.
				if (serverNeedsToken || integration.provider === 'github') {
					noteGithubSkip(
						integration,
						'token-load-failed',
						err instanceof Error ? err.message : String(err),
					)
					logger.warn(`Failed to load credentials for ${integration.provider}`, {
						integrationId: integration.id,
						error: String(err),
					})
					continue
				}
				// Otherwise: the server authenticates on Maskin credentials and the
				// envKey is decorative. Fall through with accessToken=null. This
				// is the linkedin-unipile shape (credential blob is
				// `{ account_id }` with no accessToken — token-manager throws by
				// design). Downgraded to debug so a workspace with LinkedIn
				// connected does not spam Sentry on every session boot.
				logger.debug(
					`No per-provider token for ${integration.provider}; envKey-independent server does not need one`,
					{ integrationId: integration.id, sessionId: session.id },
				)
			}

			if (integration.provider === 'github') {
				// No access means no installation token and no MCP entry for this org.
				if (access === 'none') {
					noteGithubSkip(integration, 'no-access')
					continue
				}
				// Unreachable when accessToken is null: the catch above continues on
				// getValidToken failure for github. Guard for the type checker.
				if (accessToken === null) continue

				const ownerLogin = await this.resolveGithubOwnerLogin(integration, (reason, detail) =>
					noteGithubSkip(integration, reason, detail),
				)
				if (!ownerLogin) continue

				const installationId = integration.externalId
				if (!installationId) {
					noteGithubSkip(integration, 'no-install-id')
					logger.warn(
						'GitHub integration has no externalId; cannot stamp token metadata for tool-call tagging',
						{
							integrationId: integration.id,
							sessionId: session.id,
						},
					)
					continue
				}

				// With the proxy on, the token stays in this process: the container gets neither
				// the per-owner variable nor the bare one, and reaches GitHub through a loopback
				// forwarder that carries only the agent's API key.
				if (!githubProxy) {
					envVars[`GITHUB_TOKEN_${githubOwnerLoginToEnvKey(ownerLogin)}`] = accessToken
				}
				resolvedGithubInstalls.push({
					ownerLogin,
					token: accessToken,
					integrationId: integration.id,
					installationId,
					tokenMetadata: stampTokenMetadata(accessToken, installationId),
				})
				continue
			}

			// Slack: only inject the bot token. A user token (xoxp-) here means
			// the install granted user scopes instead of bot scopes — posting
			// with it would attribute every message to the human installer
			// (the mesh-firm bug). Skip injection so the agent gets a clean
			// "Slack not configured" error from its tools rather than silently
			// posting as a person.
			if (
				integration.provider === 'slack' &&
				accessToken !== null &&
				!isSlackBotToken(accessToken)
			) {
				logger.warn(
					'Skipping Slack token injection — stored access token is not a bot (xoxb-) token',
					{
						sessionId: session.id,
						workspaceId: session.workspaceId,
						integrationId: integration.id,
						tokenPrefix: accessToken.slice(0, 5),
					},
				)
				continue
			}

			if (accessToken !== null) {
				const envVarName =
					mcp?.envKey ?? `${integration.provider.toUpperCase().replace(/-/g, '_')}_TOKEN`
				// Server-side copy, for code in this process that needs a provider
				// token without the container ever seeing it (the preflight Slack alert).
				integrationTokens[envVarName] = accessToken
				// The container only gets the token if the agent is meant to use it:
				// its own tools config (or the session's MCP list) references the
				// token variable, or the MCP server auto-injected below needs it to
				// sign in. Anything else would hand every shell-capable agent in the
				// workspace a credential it has no use for.
				const agentUsesToken =
					mcpServersReferenceEnvKey(agentToolsMcpServers, envVarName) ||
					mcpServersReferenceEnvKey(sessionConfig.mcps, envVarName)
				// A gateway provider's token never reaches the container: the agent calls it
				// through Maskin, which holds the token and enforces the agent's access. With
				// the token in the environment an agent could skip the gate with a plain curl.
				if (GATEWAY_PROVIDERS.has(integration.provider)) {
					logger.debug('Gateway provider token withheld from the container', {
						sessionId: session.id,
						provider: integration.provider,
					})
				} else if (agentUsesToken || (autoInjectServer && serverNeedsToken)) {
					envVars[envVarName] = accessToken
					toolTokenEnvNames.add(envVarName)
				} else {
					logger.debug('Integration token not injected; agent config does not reference it', {
						sessionId: session.id,
						workspaceId: session.workspaceId,
						provider: integration.provider,
					})
				}
			}
			if (autoInjectServer) {
				let serverKey = `integration-${integration.provider}`
				let serverSpec: unknown = withSessionHeader(autoInjectServer)
				const accounts = gatewayAttached.get(integration.provider) ?? []
				if (accounts.length > 1) {
					// Several accounts: one server each, named by the address.
					const slug = accountSlug(integration.externalId ?? '') || integration.id.slice(0, 8)
					serverKey = `integration-${integration.provider}-${slug}`
					if (serverKey in autoInjectedMcpServers) {
						serverKey = `${serverKey}-${integration.id.slice(0, 4)}`
					}
					serverSpec = gatewayServerSpec(integration.provider, integration.id)
				} else if (
					accounts.length === 1 &&
					integration.id !== gatewayDefaultId.get(integration.provider)
				) {
					// The only account this agent has is not the oldest one, which is what the plain
					// address answers from. Same key as ever, pointed at its own account.
					serverSpec = gatewayServerSpec(integration.provider, integration.id)
				}
				autoInjectedMcpServers[serverKey] = serverSpec
				attachedKeys.add(serverKey)
				integrationByServer.set(serverKey, integration.id)
				logger.info('Auto-injected MCP server for active integration', {
					sessionId: session.id,
					workspaceId: session.workspaceId,
					provider: integration.provider,
				})
			}
		}

		// Keychain credentials: bring-your-own keys this session's actor may read.
		const savedKeyMeta = new Map<string, SavedKeyMeta>()
		const keychainEnv = await this.buildKeychainEnv(session, savedKeyMeta)
		Object.assign(envVars, keychainEnv)
		// Kept in memory so the log writers can mask these values; see session-log-redactor.ts.
		sessionLogRedactor.register(session.id, keychainEnv)

		// Custom tool servers. One that Maskin fronts (gated) is reached through the gateway, which
		// fills any saved credential in itself and tells the agent plainly if it may not. One that
		// runs in the container gets its credentials from the env just built, so without them it
		// would start with an empty key: leave it out and tell the agent why.
		const unattached: string[] = []
		const refusedServers: string[] = []
		const pausedServers: string[] = []
		if (customServers.length > 0) {
			const index = await credentialIndex(this.db, session.workspaceId)
			// A server Maskin cannot front can only be allowed or refused whole, here, by a mandate
			// row. No row attaches it, as before. Read only when such a server exists.
			const mandateRows = customServers.some(({ integration }) => !isGatedRow(integration.config))
				? await loadMandateRows(this.db, session.workspaceId)
				: []
			for (const { integration, server } of customServers) {
				const key = customServerKey(integration)
				const gated = isGatedRow(integration.config)
				// A server that runs here cannot be paused tool by tool, so one a person trusted and that
				// has since changed (or was flagged) is left out whole until a person approves it.
				if (!mayAttachWhole(server)) {
					pausedServers.push(`- ${integration.displayName ?? 'A tool server'}`)
					continue
				}
				if (!gated && !decideServerAttach(mandateRows, session.actorId).attach) {
					refusedServers.push(serverRefusedNote(integration.displayName))
					continue
				}
				const missing = gated ? [] : referencedVars(server).filter((v) => !(v in keychainEnv))
				if (missing.length > 0) {
					// A login is never put in the container, so asking for access cannot fix it.
					const usesLogin = missing.some((v) => index.get(v)?.kind === 'login')
					const names = [...new Set(missing.map((v) => index.get(v)?.displayName ?? v))]
					unattached.push(
						`- ${integration.displayName ?? 'A tool server'}: needs ${names.map((n) => `"${n}"`).join(', ')}${usesLogin ? ' (a saved login can only be typed on your computer, not given to a tool server that runs here)' : ''}`,
					)
					continue
				}
				autoInjectedMcpServers[key] = gated ? customGatewayServerSpec(integration.id) : server
				attachedKeys.add(key)
				integrationByServer.set(key, integration.id)
			}
			if (refusedServers.length > 0 && envVars.SYSTEM_PROMPT !== undefined) {
				envVars.SYSTEM_PROMPT = `${envVars.SYSTEM_PROMPT}\n\n## Tool servers not attached\nThese tool servers were refused by a person and are not available:\n${refusedServers.join('\n')}\nDo not look for another way to reach them. If the task needs one, say so in your reply; an owner or admin can change the rule.`
			}
			if (pausedServers.length > 0 && envVars.SYSTEM_PROMPT !== undefined) {
				envVars.SYSTEM_PROMPT = `${envVars.SYSTEM_PROMPT}\n\n## Tool servers paused\nThese tool servers changed after a person approved them, or were flagged, so they are paused and not available:\n${pausedServers.join('\n')}\nDo not look for another way to reach them. If the task needs one, say so in your reply; a person can review it on the access page.`
			}
			if (unattached.length > 0 && envVars.SYSTEM_PROMPT !== undefined) {
				envVars.SYSTEM_PROMPT = `${envVars.SYSTEM_PROMPT}\n\n## Tool servers not attached\nThese tool servers are not available because they use a saved credential you cannot use yet:\n${unattached.join('\n')}\nDo not bring this up unless the task needs one of them. If it does, call list_keychain_credentials and request_keychain_access so a person can allow it, then continue in a new session.`
			}
		}

		// Inject per-org GitHub MCP server entries with literal tokens (no envsubst placeholder).
		// Each installation gets its own named entry (e.g. github-sindre-ai) so agents in
		// multi-org workspaces can target specific orgs via mcp__github-<owner>__* tools.
		// We also set bare GITHUB_TOKEN so existing agent configs using ${GITHUB_TOKEN}
		// continue to work after envsubst expansion.
		// MASKIN_GITHUB_MCP_REFRESH is the host kill switch for the token-refresh
		// supervisor. Unset (the default), "0" or "false" keeps today's entries. When on,
		// each entry mints against its OWN install, and the Maskin vars stay envsubst
		// placeholders so the key is never baked into the session row. The launch token
		// stays in env because the startup preflight reads it from there.
		const githubMcpRefresh = !['', '0', 'false'].includes(
			(process.env.MASKIN_GITHUB_MCP_REFRESH ?? '').trim().toLowerCase(),
		)
		resolvedGithubInstalls.forEach(({ ownerLogin, token, integrationId }, index) => {
			const proxyPort = GITHUB_PROXY_PORT_BASE + index
			autoInjectedMcpServers[`github-${ownerLogin.toLowerCase()}`] = githubProxy
				? {
						// GITHUB_HOST makes the binary a GitHub Enterprise client, so it asks the
						// forwarder for /api/v3, /api/graphql, /api/uploads and /raw. No supervisor:
						// the proxy mints a live token per request, so there is nothing to refresh.
						type: 'stdio',
						command: GITHUB_MCP_SERVER_SPEC.command,
						args: GITHUB_MCP_SERVER_SPEC.args,
						env: {
							GITHUB_HOST: `http://127.0.0.1:${proxyPort}`,
							GITHUB_PERSONAL_ACCESS_TOKEN: GITHUB_PROXY_PLACEHOLDER_TOKEN,
						},
					}
				: githubMcpRefresh
					? {
							type: 'stdio',
							command: GITHUB_MCP_SUPERVISED_SPEC.command,
							args: GITHUB_MCP_SUPERVISED_SPEC.args,
							env: {
								GITHUB_PERSONAL_ACCESS_TOKEN: token,
								GITHUB_MCP_INTEGRATION_ID: integrationId,
								MASKIN_API_URL: '${MASKIN_API_URL}',
								MASKIN_API_KEY: '${MASKIN_API_KEY}',
								MASKIN_WORKSPACE_ID: '${MASKIN_WORKSPACE_ID}',
								// Lets the relay ask Maskin before a write whether the session's flow is in pilot.
								MASKIN_SESSION_ID: '${SESSION_ID}',
							},
						}
					: {
							type: 'stdio',
							command: GITHUB_MCP_SERVER_SPEC.command,
							args: GITHUB_MCP_SERVER_SPEC.args,
							env: { GITHUB_PERSONAL_ACCESS_TOKEN: token },
						}
		})
		// Register the session's github installs with the log classifier so
		// tool_result envelopes coming back from the container carry a cause_tag
		// alongside the failure — the parent bet's AC-6 grep-verifier reads
		// session_logs, not this process's memory.
		const classifierInstalls: SessionGithubInstall[] = resolvedGithubInstalls.map((r) => ({
			ownerLoginLower: r.ownerLogin.toLowerCase(),
			installationId: r.installationId,
			tokenMetadata: r.tokenMetadata,
		}))
		sessionGithubLogClassifier.registerSession(session.id, classifierInstalls)
		const primaryGithubToken = githubProxy ? undefined : resolvedGithubInstalls[0]?.token
		if (primaryGithubToken) {
			envVars.GITHUB_TOKEN = primaryGithubToken
		}
		// GITHUB_INTEGRATION_ID is what tells agent-run.sh that this session has GitHub
		// at all, so it wires the git credential helper
		// (docker/agent-base/github-credential-helper.sh). The helper no longer mints
		// through GET /api/integrations/:id/github-token: that route refuses agent
		// callers now, and the helper answers from the per-owner GITHUB_TOKEN_<OWNER>
		// variables above (mandates spec, task 11).
		const primaryGithubIntegrationId = resolvedGithubInstalls[0]?.integrationId
		if (githubProxy && resolvedGithubInstalls.length > 0) {
			// One loopback forwarder per install, named with its owner and port. The image's
			// agent-run.sh starts them and rewrites git's github.com URLs per owner.
			envVars.MASKIN_GITHUB_PROXY_INSTALLS = resolvedGithubInstalls
				.map(
					(install, index) =>
						`${install.ownerLogin.toLowerCase()}=${GITHUB_PROXY_PORT_BASE + index}`,
				)
				.join(' ')
		} else if (primaryGithubIntegrationId) {
			envVars.GITHUB_INTEGRATION_ID = primaryGithubIntegrationId
			// Owner (lowercase login) -> integration id for every install. The helper no
			// longer reads this (it maps the owner to GITHUB_TOKEN_<OWNER> itself), but an
			// agent image built before that change still does, so it stays until the
			// proxy replaces the helper.
			envVars.GITHUB_INTEGRATION_IDS = JSON.stringify(
				Object.fromEntries(
					[...resolvedGithubInstalls]
						.reverse()
						.map((r) => [r.ownerLogin.toLowerCase(), r.integrationId]),
				),
			)
			// GITHUB_REPO lets the credential helper append ?repo=owner/name to the
			// token-mint request; the API side (integrations.ts githubTokenRoute)
			// uses it to re-discover the current installation id when the App is
			// reinstalled mid-session (T4's mint-on-write recovery). Left unset when
			// no defensible source resolves — a wrong slug 404s the discovery hop
			// and mis-maps to AUTH_REVOKED per T4's error mapping.
			const resolved = await this.resolveGithubRepoSlug(session)
			if (resolved.slug) {
				envVars.GITHUB_REPO = resolved.slug
				logger.info('Resolved GITHUB_REPO for GitHub App recovery hint', {
					sessionId: session.id,
					source: resolved.source,
				})
			} else {
				logger.warn('No GITHUB_REPO source resolved — recovery hint will be omitted', {
					sessionId: session.id,
					rejected: resolved.rejected,
				})
			}
		}

		// Merge user-provided env vars, filtering out reserved keys
		const RESERVED_ENV_KEYS = new Set([
			'SESSION_ID',
			'WORK_ITEM_ID',
			'AGENT_RUNTIME',
			'SYSTEM_PROMPT',
			'ACTION_PROMPT',
			'INTERACTIVE',
			'MASKIN_API_URL',
			'MASKIN_WORKSPACE_ID',
			'MASKIN_TRIGGERING_EVENT_ID',
			'ANTHROPIC_API_KEY',
			'ANTHROPIC_AUTH_TOKEN',
			'ANTHROPIC_BASE_URL',
			'ANTHROPIC_MODEL',
			'ANTHROPIC_SMALL_FAST_MODEL',
			'MASKIN_CLAUDE_EFFORT',
			'MAX_THINKING_TOKENS',
			'MASKIN_DISABLE_WEB_SEARCH',
			'OPENAI_API_KEY',
			'MAX_TURNS',
			'CODEX_APPROVAL_MODE',
			'CUSTOM_COMMAND',
			'MCP_SERVERS_JSON',
			'AGENT_MCP_JSON',
			'MASKIN_API_KEY',
			'MASKIN_MCP_ENV_SCRUB',
			'CLAUDE_OAUTH_ACCESS_TOKEN',
			'CLAUDE_OAUTH_REFRESH_TOKEN',
			'CLAUDE_OAUTH_EXPIRES_AT',
			'CLAUDE_OAUTH_SCOPES',
			'CLAUDE_OAUTH_SUBSCRIPTION_TYPE',
		])
		// EU-only: the Bedrock wiring is the launcher's. A user value could point the CLI at another
		// region or endpoint, or switch it back to a non-EU route.
		if (euOnly) {
			for (const key of EU_ONLY_RESERVED_ENV_KEYS) RESERVED_ENV_KEYS.add(key)
		}
		// Only reserve GITHUB_TOKEN when we actually injected one; otherwise a
		// user-supplied PAT (no GitHub integration configured) must pass through.
		if (primaryGithubToken) {
			RESERVED_ENV_KEYS.add('GITHUB_TOKEN')
		}
		if (primaryGithubIntegrationId) {
			RESERVED_ENV_KEYS.add('GITHUB_INTEGRATION_ID')
			RESERVED_ENV_KEYS.add('GITHUB_INTEGRATION_IDS')
			RESERVED_ENV_KEYS.add('GITHUB_REPO')
		}
		// The proxy's wiring is the launcher's, not an agent config's: a user value could point
		// the MCP server away from the forwarder or inject a token the proxy never sees.
		if (githubProxy) {
			RESERVED_ENV_KEYS.add('GITHUB_TOKEN')
			RESERVED_ENV_KEYS.add('GITHUB_HOST')
			RESERVED_ENV_KEYS.add('MASKIN_GITHUB_PROXY_INSTALLS')
		}
		const userEnvVars = (sessionConfig.env_vars as Record<string, string>) ?? {}
		for (const [key, value] of Object.entries(userEnvVars)) {
			if (!RESERVED_ENV_KEYS.has(key) && !key.startsWith('GITHUB_TOKEN_')) {
				envVars[key] = value
			} else {
				logger.warn(`Ignoring reserved env var from user config: ${key}`, {
					sessionId: session.id,
				})
			}
		}

		// Actor-level secrets: copy the AGENT_SECRET_* names listed in tools.envFrom
		// from the API process env, so headers can use ${AGENT_SECRET_X} (expanded by
		// envsubst in agent-run.sh). Values go into the launch env only: never into
		// the session row or config, never into a log line.
		const actorSecrets = resolveActorSecretEnv(agentTools?.envFrom, process.env)
		Object.assign(envVars, actorSecrets.env)
		if (actorSecrets.ignored.length > 0) {
			logger.warn('Ignoring envFrom names without the AGENT_SECRET_ prefix', {
				sessionId: session.id,
				names: actorSecrets.ignored,
			})
		}
		if (actorSecrets.unset.length > 0) {
			logger.warn('envFrom names are unset on the API service; skipped', {
				sessionId: session.id,
				names: actorSecrets.unset,
			})
		}

		// Session-level MCP config (convert array → { mcpServers: { ... } } format), merged
		// with auto-injected workspace MCPs and per-org GitHub MCPs. Keys are namespaced so
		// the sources can't collide (github-<owner>, integration-<provider>, session-mcp-N).
		const mcps = sessionConfig.mcps as Array<Record<string, unknown>> | undefined
		// Custom-extension servers start behind the guard wrapper (default-deny per
		// tool). Built-in integrations are left alone.
		await applyExtensionGuards({
			db: this.db,
			sessionId: session.id,
			workspaceId: session.workspaceId,
			agentId: agent.id,
			apiUrl: maskinApiUrl,
			servers: autoInjectedMcpServers,
		})
		const sessionMcpServers: Record<string, unknown> = { ...autoInjectedMcpServers }
		if (mcps?.length) {
			if (Object.keys(keychainEnv).length > 0) {
				// A vaulted key reached this session: a session-level command could dump it,
				// and a session-level http entry could send it to a server the caller chose.
				const { kept, dropped } = stripSessionLevelMcps(mcps)
				Object.assign(sessionMcpServers, kept)
				for (const entry of dropped) {
					logger.warn('Session-level MCP entry dropped: a Keychain key is in this session', {
						sessionId: session.id,
						workspaceId: session.workspaceId,
						entry: entry.name,
						reason: entry.reason,
					})
				}
			} else {
				for (const [i, mcp] of mcps.entries()) {
					sessionMcpServers[`session-mcp-${i}`] = mcp
				}
			}
		}

		// The Maskin MCP server is on every agent, whether or not its own config lists it: without
		// it the agent cannot do anything in Maskin. It is not a per-agent choice.
		if (!hasMaskinMcpEntry(agentToolsMcpServers, sessionMcpServers)) {
			sessionMcpServers[MASKIN_MCP_SERVER_KEY] = MASKIN_MCP_SERVER
		}

		// With the GitHub proxy on there is no installation token in the launch env to probe,
		// and the proxy answers health on demand. So the preflight only runs on today's path.
		let preflightVerdicts: PreflightVerdict[] = []
		if (!githubProxy) {
			// Startup preflight: live-validate every attached GitHub identity BEFORE the
			// container launches. Each identity gets one authenticated read + one
			// write-scope probe; a missing token short-circuits without touching the
			// network (that's how 2026-07-11 dropped calls into the anonymous 60/hr
			// bucket). Failed identities are gated by dropping their MCP entries from
			// both the agent config and the session config, so subsequent tool calls
			// under that namespace cannot fire. One consolidated Slack alert per session
			// lands on C075JBZ65RT so a task never has to rediscover the outage.
			// Each `github-<owner>` MCP entry's token was minted from a specific
			// installation (see resolvedGithubInstalls above) — carry that id through
			// to the verdict so a Slack alert or log line names the exact installation
			// behind an unexpected failure, instead of just the MCP server name.
			const installationIdByMcpName = new Map(
				resolvedGithubInstalls.map((install) => [
					`github-${install.ownerLogin.toLowerCase()}`,
					install.installationId,
				]),
			)
			// When the session already resolved an actual target repo (envVars.GITHUB_REPO,
			// set above from resolveGithubRepoSlug), probe that exact repo's write scope for
			// the matching org's installation instead of the broader `/installation/repositories`
			// check — it's the repo the session will actually push to, so it's the most precise
			// signal available. Only wire it to the installation whose org owns that repo; a
			// different org's installation has no relationship to it and keeps the fallback probe.
			const targetRepoOwner = envVars.GITHUB_REPO?.split('/')[0]?.toLowerCase()
			const writeProbeRepoByMcpName = new Map(
				resolvedGithubInstalls
					.filter(
						(install) => targetRepoOwner && install.ownerLogin.toLowerCase() === targetRepoOwner,
					)
					.map((install) => [
						`github-${install.ownerLogin.toLowerCase()}`,
						envVars.GITHUB_REPO as string,
					]),
			)
			const preflightIdentities = collectGitHubMcpIdentities(
				[agentToolsMcpServers, sessionMcpServers],
				envVars,
			).map((id) => ({
				...id,
				installationId: installationIdByMcpName.get(id.name),
				writeProbeRepo: writeProbeRepoByMcpName.get(id.name),
			}))
			if (preflightIdentities.length > 0) {
				// Backup rule (off unless MASKIN_GITHUB_BACKUP_OWNERS names an org): the backup
				// install's server is attached only when the others are refused with 401 or 403.
				// The org that owns the target repo, and a server the agent lists itself, stay.
				const backupOwners = githubBackupOwners()
				const backupNames = new Set(
					[...backupOwners]
						.filter((owner) => owner !== targetRepoOwner)
						.map((owner) => `github-${owner}`)
						.filter((name) => !(agentToolsMcpServers && name in agentToolsMcpServers)),
				)
				const checked = await preflightWithBackup(
					preflightIdentities,
					backupNames,
					runGitHubPreflight,
				)
				preflightVerdicts = checked.verdicts
				for (const name of checked.dropped) delete sessionMcpServers[name]
				if (checked.dropped.length > 0) {
					logger.info('Backup GitHub server left out: the others answered', {
						sessionId: session.id,
						dropped: checked.dropped,
					})
				}
				const failed = preflightVerdicts.filter((v) => !v.healthy)
				if (failed.length > 0) {
					logger.warn('GitHub preflight failed for one or more identities', {
						sessionId: session.id,
						workspaceId: session.workspaceId,
						failed: failed.map((v) => ({
							name: v.name,
							failureClass: v.failureClass,
							installationId: v.installationId,
							statusSnippet: v.statusSnippet,
						})),
						skippedInstalls: githubInstallSkips.map(formatGitHubInstallSkip),
					})
					// A `missing-token` verdict means an install was skipped above. Name the skips in the
					// alert and keep them in the session log: the host log only holds about 2 minutes.
					const skippedInstalls = failed.some((v) => v.failureClass === 'missing-token')
						? githubInstallSkips
						: []
					if (skippedInstalls.length > 0) {
						await this.insertSystemLog(
							session.id,
							`GitHub preflight: no token attached. Installs skipped at launch: ${skippedInstalls
								.map(formatGitHubInstallSkip)
								.join('; ')}`,
						).catch((err) =>
							logger.warn('Failed to store GitHub install skip reasons', {
								sessionId: session.id,
								error: err instanceof Error ? err.message : String(err),
							}),
						)
					}
					const slackBotToken = envVars.SLACK_BOT_TOKEN ?? integrationTokens.SLACK_BOT_TOKEN
					if (slackBotToken) {
						await postGitHubPreflightSlackAlert({
							botToken: slackBotToken,
							channelId: GITHUB_PREFLIGHT_SLACK_CHANNEL,
							verdicts: preflightVerdicts,
							context: {
								sessionId: session.id,
								workspaceId: session.workspaceId,
								skippedInstalls,
							},
						})
					} else {
						logger.warn(
							'GitHub preflight failed but no SLACK_BOT_TOKEN available — alert not sent',
							{
								sessionId: session.id,
								workspaceId: session.workspaceId,
							},
						)
					}
				}
			}
		}
		// Entries that point at a gateway provider's own server go through Maskin instead.
		const gatewayUpstreams = gatewayUpstreamUrls()
		const gatedAgentToolsMcpServers = rewriteMcpServersForGateway(
			stripFailedIdentities(agentToolsMcpServers, preflightVerdicts) ?? undefined,
			gatewayUpstreams,
		).servers
		const rewrittenSessionMcpServers =
			rewriteMcpServersForGateway(
				stripFailedIdentities(sessionMcpServers, preflightVerdicts),
				gatewayUpstreams,
			).servers ?? {}
		// An integration the agent was granted, and also added by hand, is one server, not two.
		const gatedSessionMcpServers = dropAlreadyConfigured(rewrittenSessionMcpServers, attachedKeys, [
			gatedAgentToolsMcpServers,
			Object.fromEntries(
				Object.entries(rewrittenSessionMcpServers).filter(([key]) => !attachedKeys.has(key)),
			),
		]).servers

		// Stamp the session id onto every Maskin MCP entry so `POST /mcp` can
		// attribute each tool call to this session (see routes/mcp.ts
		// `resolveSessionIdentity`). Done here at launch rather than in the stored
		// agent config so it also covers agents backfilled by
		// 0014_backfill_maskin_mcp_on_agents.sql — no data migration needed. The
		// `${SESSION_ID}` placeholder is expanded by the same `envsubst` pass in
		// agent-run.sh's setup_mcps() that already expands ${MASKIN_API_KEY}.
		//
		// When the session was dispatched from a comment we also inject
		// MASKIN_TRIGGERING_EVENT_ID into the container env and ask the stamper
		// to add the matching header, so create_comment defaults reply-in-thread
		// on the /mcp route without any per-agent prompt rule (task-tool level
		// fix for the "agents post standalone comments" defect).
		const hasTriggeringEventId = sourceCommentEventId !== undefined
		if (hasTriggeringEventId) {
			envVars.MASKIN_TRIGGERING_EVENT_ID = String(sourceCommentEventId)
		}
		const stampedAgentToolsMcpServers = stampMaskinSessionHeader(gatedAgentToolsMcpServers, {
			includeTriggeringEventId: hasTriggeringEventId,
		})
		const stampedSessionMcpServers =
			stampMaskinSessionHeader(gatedSessionMcpServers, {
				includeTriggeringEventId: hasTriggeringEventId,
			}) ?? {}

		if (agentTools && Object.keys(agentTools).length > 0) {
			const gatedAgentTools = stampedAgentToolsMcpServers
				? { ...agentTools, mcpServers: stampedAgentToolsMcpServers }
				: agentTools
			envVars.AGENT_MCP_JSON = JSON.stringify(gatedAgentTools)
		}
		if (Object.keys(stampedSessionMcpServers).length > 0) {
			envVars.MCP_SERVERS_JSON = JSON.stringify({ mcpServers: stampedSessionMcpServers })
		}
		// agent-run.sh merges the agent's own servers with the session's, so both are
		// configured. A legacy Playwright entry that points at an unset BROWSER_CDP_URL is
		// dropped there on purpose and is not a server that failed to start.
		const configuredMcpServers = {
			...(stampedAgentToolsMcpServers ?? {}),
			...stampedSessionMcpServers,
		}
		const configuredMcpNames = Object.entries(configuredMcpServers)
			.filter(
				([, spec]) =>
					Boolean(envVars.BROWSER_CDP_URL) || !JSON.stringify(spec).includes('${BROWSER_CDP_URL}'),
			)
			.map(([name]) => name)
		this.mcpExpected.set(session.id, {
			workspaceId: session.workspaceId,
			names: configuredMcpNames,
			integrationByServer: new Map(
				[...integrationByServer].filter(([name]) => configuredMcpNames.includes(name)),
			),
		})

		const image =
			(sessionConfig.base_image as string) ?? process.env.AGENT_BASE_IMAGE ?? 'agent-base:latest'
		// memory_mb / cpu_shares are the Docker-native units used historically;
		// the spec exposes MiB and a CPU count so apps/agent-server can pass
		// them through to libkrun without re-translating per call site.
		const memoryMib = (sessionConfig.memory_mb as number) ?? 4096
		const cpuShares = (sessionConfig.cpu_shares as number) ?? 1024
		const cpus = Math.max(1, Math.round(cpuShares / 1024))

		// A KEYCHAIN_ reference the launch env does not hold expands to an empty string
		// in the container: an agent that is not granted the key, or a name that matches
		// none. Log the reference name and the reason, never a value.
		for (const { server, envName } of [
			...findUnresolvedKeychainReferences(stampedAgentToolsMcpServers ?? {}, envVars),
			...findUnresolvedKeychainReferences(stampedSessionMcpServers, envVars),
		]) {
			logger.warn('Keychain reference resolves to nothing', {
				sessionId: session.id,
				workspaceId: session.workspaceId,
				server,
				envName,
				reason: 'key not granted to this agent, or no key by this name',
			})
		}

		// Hidden saved keys (bet "Keys stay outside the agent's box"). Switch on for this workspace:
		// every saved key and every token named in a tool server's settings that has allowed sites
		// leaves the launch env and travels as a secret, so the box holds only a stand-in. Switch off
		// (the default): the plan returns the env as it is and no secret. A key with no sites keeps
		// working as today and is counted in the line below.
		const keyPlan = planLaunchKeys({
			enabled: isFlagEnabledForWorkspace(session.workspaceId, FLAGS.HIDDEN_SAVED_KEYS),
			env: envVars,
			savedKeys: savedKeyMeta,
			toolTokenNames: toolTokenEnvNames,
			servers: [stampedAgentToolsMcpServers ?? {}, stampedSessionMcpServers],
			// The Maskin session key goes only to the Maskin API address, the Claude login token only
			// to the model host. A plain-http API address (local development) keeps the key real.
			platformKeys: [
				{ name: 'MASKIN_API_KEY', hosts: hostsForMaskinApi(maskinApiUrl) },
				{ name: 'CLAUDE_OAUTH_ACCESS_TOKEN', hosts: [...CLAUDE_TOKEN_HOSTS] },
			],
		})
		// The guard count the bet reads: real third-party keys put in the box, and stand-ins. Names
		// only, never a value.
		logger.info('Session launch keys', {
			sessionId: session.id,
			workspaceId: session.workspaceId,
			...keyPlan.counts,
			realKeyNames: keyPlan.keptReal.map((k) => k.name),
		})

		// One start log for both launch paths (local launchContainer and the
		// production buildStartRequest), with every value redacted: see redactLaunchEnv.
		logger.info('Session launch env built', {
			sessionId: session.id,
			workspaceId: session.workspaceId,
			env: redactLaunchEnv(envVars),
			hiddenKeys: keyPlan.secrets.map((x) => x.name),
		})

		return {
			image,
			env: keyPlan.env,
			secrets: keyPlan.secrets,
			memoryMib,
			cpus,
			cpuShares,
			skillsManifest,
			skillsAttached,
		}
	}

	/**
	 * The grants block for this agent (rungs and capability names only), read from the grants table
	 * at launch so a changed rung shows in the next session, then its recent corrections (at most 5
	 * lines, codes and names only). Empty with no grants and no corrections. Best effort: a failed
	 * lookup leaves it out and the session starts as it did before.
	 */
	private async loadGrantsBlock(session: typeof sessions.$inferSelect): Promise<string> {
		try {
			const grants = await loadCapabilityGrants(this.db, session.workspaceId)
			// The agent's recent corrections come right after the grants line, matched by capability.
			const corrections = await loadCorrectionsBlock(this.db, {
				workspaceId: session.workspaceId,
				agentId: session.actorId,
				grantedCapabilities: new Set(
					grants
						.filter((g) => g.agentId === session.actorId || g.agentId === null)
						.map((g) => g.capability),
				),
			})
			return `${buildGrantsLine(session.actorId, grants)}${corrections}`
		} catch (err) {
			logger.warn('Could not load the agent grants', {
				sessionId: session.id,
				error: err instanceof Error ? err.name : 'unknown',
			})
			return ''
		}
	}

	/**
	 * Env vars for the Keychain credentials this session may read: bring-your-own API
	 * keys, active or still inside their undo window, that an agent grant names for the
	 * session's actor. A saved LOGIN is never injected, so its password never reaches the
	 * session: the agent types it with desktop_type and a {{keychain:Name.password}}
	 * reference that Maskin fills in (lib/integrations/keychain-typing.ts). The grant filter runs in SQL so a key
	 * scoped to another actor is never decrypted and never writes a denied-read event
	 * on every launch of an unrelated agent. Each match then goes through getCredential,
	 * which re-checks status and scope, decrypts, and writes the audit row.
	 *
	 * A key whose config sets expose_to_agent_sessions to false is left out, as for any
	 * other integration.
	 *
	 * Name: KEYCHAIN_BYO_APIKEY_{SLUG of the display name}. A name with no usable
	 * characters is skipped, and so is a later credential whose name an earlier one
	 * already took (oldest wins), each with a warning that carries no value.
	 */
	/** The checklist block for the use cases installed on an agent. Never throws: a bad entry is left out. */
	private useCaseBlockOf(metadata: unknown): string {
		try {
			return buildUseCaseLine(readInstalledUseCases(metadata))
		} catch {
			return ''
		}
	}

	/** True when this run carries a work item and its workspace has the work judge on. Best effort. */
	private async workJudgeOn(session: typeof sessions.$inferSelect): Promise<boolean> {
		if (!session.workItemId) return false
		try {
			const [ws] = await this.db
				.select({ settings: workspaces.settings })
				.from(workspaces)
				.where(eq(workspaces.id, session.workspaceId))
				.limit(1)
			return readWorkJudgeMode(ws?.settings) !== 'off'
		} catch {
			return false
		}
	}

	/** The agent's access per integration. Best effort: a failed lookup falls back to each integration's default. */
	private async loadAgentAccess(
		session: typeof sessions.$inferSelect,
	): Promise<ActorIntegrationAccess[]> {
		try {
			// The conversation, so an Allow for just this chat shows in the access block.
			return await listAgentAccess(this.db, session.workspaceId, session.actorId, {
				conversationId: session.conversationId,
			})
		} catch (err) {
			logger.warn('Could not load the agent integration access', {
				sessionId: session.id,
				error: err instanceof Error ? err.name : 'unknown',
			})
			return []
		}
	}

	/**
	 * The skills of the integrations this agent may use, by provider key, limited to the ones the
	 * workspace really has. Staged into the session next to the attached skills, and named in the
	 * Integration access block. Best effort: a failed lookup means no extra skills.
	 */
	private async loadIntegrationSkills(
		session: typeof sessions.$inferSelect,
		accessRows?: ActorIntegrationAccess[],
	): Promise<Map<string, string>> {
		try {
			const wanted = integrationSkillsFor(accessRows ?? (await this.loadAgentAccess(session)))
			if (wanted.size === 0) return wanted
			const present = await this.agentStorage.existingSkillNames(session.workspaceId, [
				...wanted.values(),
			])
			return new Map([...wanted].filter(([, name]) => present.has(name)))
		} catch (err) {
			logger.warn('Could not resolve the integration skills', {
				sessionId: session.id,
				error: err instanceof Error ? err.name : 'unknown',
			})
			return new Map()
		}
	}

	private async buildKeychainEnv(
		session: typeof sessions.$inferSelect,
		/** Filled with each injected key's provider and config (its allowed sites), by env var name. */
		meta?: Map<string, SavedKeyMeta>,
	): Promise<Record<string, string>> {
		const env: Record<string, string> = {}
		// A workspace that has moved keeps its access in grants, not in the old tables the SQL below
		// reads: its keys are all candidates, and each is asked of the grants (resolveEffectiveLevel).
		// Read in the same query, so a launch costs no extra lookup.
		const movedSql = sql<boolean>`COALESCE((SELECT (workspaces.settings->>'grants_moved_at') IS NOT NULL FROM workspaces WHERE workspaces.id = integrations.workspace_id), false)`
		const candidates = await this.db
			.select({
				id: integrations.id,
				displayName: integrations.displayName,
				providerMode: integrations.providerMode,
				moved: movedSql,
				provider: integrations.provider,
				config: integrations.config,
			})
			.from(integrations)
			.where(
				and(
					eq(integrations.workspaceId, session.workspaceId),
					eq(integrations.providerMode, 'byo_apikey'),
					inArray(integrations.status, ['active', 'pending_undo']),
					// Main's per-integration switch (config.expose_to_agent_sessions === false):
					// a switched-off key is neither injected nor decrypted, so no read is audited.
					sql`NOT (${integrations.config} @> '{"expose_to_agent_sessions":false}'::jsonb)`,
					// The same rule as effectiveAccess: the agent's own grant ('none' is off), else the
					// credential's default ('none' unless a person set it to 'read', meaning every agent).
					// Written as literal qualified SQL, not Drizzle column objects: a correlated subquery
					// built from those renders unqualified (known-pitfalls.md).
					// An Allow for this one chat counts too, but only for sessions in that conversation.
					sql`(${movedSql} OR EXISTS (SELECT 1 FROM agent_grants WHERE agent_grants.integration_id = integrations.id AND agent_grants.actor_id = ${session.actorId} AND agent_grants.access <> 'none') OR (integrations.default_agent_access = 'read' AND NOT EXISTS (SELECT 1 FROM agent_grants WHERE agent_grants.integration_id = integrations.id AND agent_grants.actor_id = ${session.actorId})) OR EXISTS (SELECT 1 FROM agent_chat_grants WHERE agent_chat_grants.integration_id = integrations.id AND agent_chat_grants.actor_id = ${session.actorId} AND agent_chat_grants.conversation_id = ${session.conversationId ?? null}))`,
				),
			)
			.orderBy(asc(integrations.createdAt))
		const rows: typeof candidates = []
		for (const row of candidates) {
			if (GATE_READS_GRANTS && row.moved === true) {
				const level = await resolveEffectiveLevel(
					this.db,
					session.workspaceId,
					row.id,
					session.actorId,
					null,
					{ conversationId: session.conversationId },
				)
				if (level === null || !hasAnyAccess(level)) continue
			}
			rows.push(row)
		}

		for (const row of rows) {
			const name = row.displayName ? byoApiKeyEnvName(row.displayName) : null
			if (!name) {
				logger.warn('Keychain credential has no usable name for an env var; not injected', {
					sessionId: session.id,
					integrationId: row.id,
				})
				continue
			}
			if (name in env) {
				logger.warn('Keychain credential skipped: another one already took this env var name', {
					sessionId: session.id,
					integrationId: row.id,
					envName: name,
				})
				continue
			}
			try {
				const credential = await getCredential(this.db, session.workspaceId, row.id, {
					requestingActorId: session.actorId,
					conversationId: session.conversationId,
					sessionId: session.id,
					requestId: `launch:${session.id}:${row.id}`,
				})
				env[name] = credential.value
				meta?.set(name, {
					provider: row.provider ?? null,
					config: (row.config as SavedKeyMeta['config']) ?? null,
				})
			} catch (err) {
				// Undone, or its grants changed, between the query and the read. Either way
				// this session does not get it.
				if (err instanceof CredentialUndoneError || err instanceof ScopeDeniedError) {
					logger.info('Keychain credential no longer readable at launch; not injected', {
						sessionId: session.id,
						integrationId: row.id,
						reason: err.name,
					})
					continue
				}
				// Anything else (a DEK that will not unwrap, a broken row): skip this one key and log. A
				// session that starts without it fails visibly on the first call that needs
				// it; failing the launch would take every agent in the workspace down with it.
				logger.error('Keychain credential could not be read at launch; not injected', {
					sessionId: session.id,
					integrationId: row.id,
					error: err instanceof Error ? err.name : 'unknown',
				})
			}
		}
		return env
	}

	/**
	 * Resolve the `owner/name` slug for the container's `GITHUB_REPO` env var,
	 * consumed by the git credential helper as a `?repo=` hint on token-mint
	 * requests. Sourcing order, per T8:
	 *   1. task-level override — the scoped task's own `metadata.repo`
	 *   2. bet — either the scoped bet's `metadata.repo`, or the parent bet
	 *      reached via a `breaks_into` edge on the scoped task
	 *   3. sandbox default — `process.env.GITHUB_REPO`
	 * Every candidate is normalized (strip https/ssh URL forms and .git suffix)
	 * and re-checked against T4's `REPO_SLUG_RE`. A malformed candidate is
	 * skipped with a `rejected:<label>` marker so we never forward a wrong slug
	 * to the token route (which would 404 the discovery hop and mis-map to
	 * AUTH_REVOKED per T4's error mapping).
	 */
	async resolveGithubRepoSlug(session: typeof sessions.$inferSelect): Promise<{
		slug: string | null
		source: 'task' | 'bet' | 'env' | 'none'
		rejected?: string
	}> {
		const scopedRows = await this.db
			.select({ id: objects.id, type: objects.type, metadata: objects.metadata })
			.from(objects)
			.where(eq(objects.activeSessionId, session.id))
			.limit(1)
		const scoped = scopedRows[0]

		// 1. task-level override
		if (scoped?.type === 'task') {
			const raw = (scoped.metadata as Record<string, unknown> | null)?.repo
			if (typeof raw === 'string' && raw.trim() !== '') {
				const slug = normalizeRepoSlug(raw)
				if (slug) return { slug, source: 'task' }
				return { slug: null, source: 'none', rejected: `task:${scoped.id}` }
			}
		}

		// 2. bet.metadata.repo — the scoped bet itself, or the parent bet via
		//    a `breaks_into` edge on the scoped task (either direction).
		let betId: string | null = null
		if (scoped?.type === 'bet') {
			betId = scoped.id
		} else if (scoped?.type === 'task') {
			// `relationships.sourceType`/`targetType` are storage-layer labels
			// constrained to 'object' | 'file' (see 0046_relationship_type_check.sql)
			// — they never carry the specialized object type. Resolve the other
			// endpoint by id and check its actual type via `objects.type`, same
			// pattern as the object graph endpoint in routes/objects.ts.
			const edgeRows = await this.db
				.select({
					sourceId: relationships.sourceId,
					targetId: relationships.targetId,
				})
				.from(relationships)
				.where(
					and(
						openLinks,
						eq(relationships.type, 'breaks_into'),
						or(eq(relationships.sourceId, scoped.id), eq(relationships.targetId, scoped.id)),
					),
				)
			const otherIds = [
				...new Set(
					edgeRows
						.map((edge) => (edge.sourceId === scoped.id ? edge.targetId : edge.sourceId))
						.filter((otherId) => otherId !== scoped.id),
				),
			]
			if (otherIds.length > 0) {
				const betRows = await this.db
					.select({ id: objects.id })
					.from(objects)
					.where(and(inArray(objects.id, otherIds), eq(objects.type, 'bet')))
					.limit(1)
				betId = betRows[0]?.id ?? null
			}
		}
		if (betId) {
			const betRows = await this.db
				.select({ metadata: objects.metadata })
				.from(objects)
				.where(eq(objects.id, betId))
				.limit(1)
			const raw = (betRows[0]?.metadata as Record<string, unknown> | null)?.repo
			if (typeof raw === 'string' && raw.trim() !== '') {
				const slug = normalizeRepoSlug(raw)
				if (slug) return { slug, source: 'bet' }
				return { slug: null, source: 'none', rejected: `bet:${betId}` }
			}
		}

		// 3. sandbox default
		const envRaw = process.env.GITHUB_REPO
		if (typeof envRaw === 'string' && envRaw.trim() !== '') {
			const slug = normalizeRepoSlug(envRaw)
			if (slug) return { slug, source: 'env' }
			return { slug: null, source: 'none', rejected: 'env:GITHUB_REPO' }
		}

		return { slug: null, source: 'none' }
	}

	/**
	 * Shared helper: build the launch spec and create+start the local Docker
	 * container. Local-dev only — production goes through the dispatch queue
	 * to apps/agent-server.
	 */
	private async launchContainer(
		session: typeof sessions.$inferSelect,
		tempDir: string,
		containerName?: string,
	): Promise<string> {
		const spec = await this.buildLaunchSpec(session)
		// No sandbox engine on this path, so a key that would be a stand-in stays an env value.
		const envVars = {
			...spec.env,
			...Object.fromEntries(spec.secrets.map((x) => [x.name, x.value])),
		}
		const name = containerName ?? `anko-session-${session.id.slice(0, 8)}`

		// Ensure the image exists — rebuild if it was pruned or lost. Shares an
		// in-flight build with warmAgentBaseImage() so a session starting during
		// boot warm-up doesn't trigger a redundant concurrent build.
		if (spec.image === 'agent-base:latest' && this.agentBaseBuildContext) {
			await this.prepareAgentBaseImage()
		}

		// entrypoint.sh waits for this file before running agent-run.sh (two-phase
		// startup for microsandbox). The local Docker path must write it here so
		// the container doesn't sleep forever.
		await writeFile(join(tempDir, '.exec-trigger'), '1', { mode: 0o644 })

		const containerId = await this.containers.create({
			image: spec.image,
			name,
			env: envVars,
			memoryMb: spec.memoryMib,
			cpuShares: spec.cpuShares,
			binds: [`${tempDir}:/agent:rw`],
			interactive: session.interactive,
		})

		await this.containers.start(containerId)

		if (session.interactive) {
			await this.containers.attachStdin(session.id, containerId)
			if (session.actionPrompt.trim().length > 0) {
				// First turn on a freshly-attached interactive stdin. Generalizes
				// actionPrompt beyond the non-interactive ACTION_PROMPT env var: an
				// interactive session creator can seed the CLI's first turn this
				// way — the conversation-responder uses it to inject full
				// conversation history, since interactive sessions get no
				// ACTION_PROMPT env var at all.
				const seedTurnMessageId = (
					session.config as { conversation?: { message_id?: number } } | null
				)?.conversation?.message_id
				await this.writeInput(
					session.id,
					{
						type: 'user',
						message: {
							role: 'user',
							// A first start only: a resume keeps the line it had.
							content: withRunTiming(session, session.startedAt ? null : new Date()),
						},
					},
					undefined,
					seedTurnMessageId,
				).catch((err) => {
					// Don't fail session startup over the seed turn — the session is
					// still usable via a later /input call, just without its opening
					// context. Surface loudly since a silently context-less chat
					// agent is a confusing failure mode for callers relying on this.
					logger.error('Failed to deliver initial interactive turn', {
						sessionId: session.id,
						error: err instanceof Error ? err.message : String(err),
					})
				})
			}
		}

		return containerId
	}

	/**
	 * Return the GitHub owner_login for an integration row, lazily backfilling it
	 * via the GitHub API and persisting back to the row when missing. Returns
	 * undefined (and logs) if the backfill cannot complete — the caller skips that
	 * integration rather than failing the whole session.
	 */
	private async resolveGithubOwnerLogin(
		integration: typeof integrations.$inferSelect,
		onSkip?: (reason: 'no-install-id' | 'owner-lookup-failed', detail?: string) => void,
	): Promise<string | undefined> {
		const config = (integration.config as IntegrationConfig | null) ?? {}
		if (config.owner_login) return config.owner_login

		const installationId = integration.externalId
		if (!installationId) {
			onSkip?.('no-install-id')
			logger.warn('GitHub integration has no externalId; cannot backfill owner_login', {
				integrationId: integration.id,
			})
			return undefined
		}

		try {
			const ownerLogin = await fetchInstallationOwnerLogin(installationId)
			await this.db
				.update(integrations)
				.set({
					config: { ...config, owner_login: ownerLogin },
					updatedAt: new Date(),
				})
				.where(eq(integrations.id, integration.id))
			logger.info('Backfilled owner_login for GitHub integration', {
				integrationId: integration.id,
				ownerLogin,
			})
			return ownerLogin
		} catch (err) {
			onSkip?.('owner-lookup-failed', err instanceof Error ? err.message : String(err))
			logger.warn('Failed to backfill owner_login for GitHub integration; skipping', {
				integrationId: integration.id,
				installationId,
				error: err instanceof Error ? err.message : String(err),
			})
			return undefined
		}
	}

	private computeTimeout(session: typeof sessions.$inferSelect): Date {
		const sessionConfig = session.config as Record<string, unknown>
		const timeoutSeconds = (sessionConfig.timeout_seconds as number) ?? 7200
		return new Date(Date.now() + timeoutSeconds * 1000)
	}

	private streamContainerLogs(sessionId: string, containerId: string) {
		const drained = (async () => {
			// First connect replays history (`tail: 'all'`); reconnects after a
			// transient drop backfill from the timestamp of the last chunk we
			// actually ingested (`since`) instead of jumping to "now", so a
			// dropped connection doesn't silently lose whatever was emitted
			// during the gap. `since` has 1-second resolution, so a reconnect
			// can re-deliver up to ~1s of already-persisted content — accepted
			// as a minor duplicate over losing the gap outright.
			let attempt = 0
			let firstConnect = true
			let lastChunkAt: number | undefined
			while (true) {
				try {
					const logOpts = firstConnect
						? {}
						: lastChunkAt
							? { sinceUnixSec: Math.floor(lastChunkAt / 1000) }
							: { tail: 0 as const }
					firstConnect = false
					for await (const rawChunk of this.containers.logs(containerId, true, logOpts)) {
						attempt = 0
						lastChunkAt = Date.now()
						const chunk = { ...rawChunk, data: sessionLogRedactor.redact(sessionId, rawChunk.data) }
						if (
							chunk.stream === 'stdout' &&
							thinkingRowThrottle.shouldDrop(sessionId, chunk.data)
						) {
							continue
						}
						if (chunk.stream === 'stdout') {
							await this.emitGithubCauseTagIfAny(sessionId, chunk.data)
							await this.emitUnhealthyMcpWarningIfAny(sessionId, chunk.data)
						}
						const [log] = await this.db
							.insert(sessionLogs)
							.values({
								sessionId,
								stream: chunk.stream,
								content: chunk.data,
							})
							.returning()

						if (log) {
							this.emit('log', {
								sessionId,
								logId: log.id,
								stream: chunk.stream,
								data: chunk.data,
							} satisfies SessionLogEvent)
							if (chunk.stream === 'stdout') {
								await this.turnFinalizer.onStdout(sessionId, chunk.data, log.id)
								await this.recordTurnUsage(sessionId, chunk.data)
								this.observeFirstCallSize(sessionId, chunk.data)
								await this.observeTurnSize(sessionId, chunk.data)
							}
						}

						if (chunk.stream === 'stdout') {
							const sessionData = this.activeSessions.get(sessionId)
							if (sessionData) {
								const next = (sessionData.stdoutTail ?? '') + chunk.data
								sessionData.stdoutTail =
									next.length > SessionManager.STDOUT_TAIL_BYTES
										? next.slice(next.length - SessionManager.STDOUT_TAIL_BYTES)
										: next
							}
						}
					}
					// Stream ended naturally — container exited and Docker closed the
					// connection. `watchContainerExit` will handle terminal cleanup.
					return
				} catch (err) {
					attempt++
					logger.warn('Log stream errored', {
						sessionId,
						error: String(err),
						attempt,
					})

					// If the container is gone we can't recover the stream. Let the
					// exit watcher take it from here.
					if (!(await this.isContainerAlive(containerId))) {
						logger.info('Log stream ended; container no longer running', { sessionId })
						return
					}

					if (attempt === 1) {
						// Mark the start of a drop incident (once, not on every retry
						// within it) so a gap is visible even if the reconnect below
						// succeeds and the exhaustion marker never fires.
						const resumePoint = lastChunkAt ? new Date(lastChunkAt).toISOString() : 'stream start'
						await this.insertSystemLog(
							sessionId,
							`Log stream dropped — reconnecting (resuming from ${resumePoint})`,
						).catch((logErr) =>
							logger.error('Failed to write log-stream-dropped system log', {
								sessionId,
								error: String(logErr),
							}),
						)
					}

					if (attempt >= SessionManager.LOG_STREAM_MAX_RECONNECTS) {
						// Genuinely cannot reattach. Surface to SSE clients so they
						// don't sit on a blank spinner indefinitely.
						await this.insertSystemLog(
							sessionId,
							'Log stream interrupted — session may still be running',
						).catch((logErr) =>
							logger.error('Failed to write log-stream-interrupted system log', {
								sessionId,
								error: String(logErr),
							}),
						)
						return
					}

					await new Promise((resolve) =>
						setTimeout(resolve, SessionManager.LOG_STREAM_RECONNECT_DELAY_MS),
					)
				}
			}
		})()

		const sessionData = this.activeSessions.get(sessionId)
		if (sessionData) sessionData.logsDrained = drained
	}

	private watchContainerExit(sessionId: string, containerId: string) {
		// Tolerate a few transient Docker API failures in a row before giving
		// up and marking the session failed — a single EBUSY/socket timeout
		// shouldn't strand the session as "running" until the hour-long
		// timeout reaper catches it.
		const MAX_CONSECUTIVE_INSPECT_FAILURES = 5
		let consecutiveFailures = 0
		const poll = async () => {
			try {
				const status = await this.containers.inspect(containerId)
				consecutiveFailures = 0
				if (!status.running) {
					await this.handleCompletion(sessionId, containerId, status.exitCode)
					return
				}
			} catch (err) {
				consecutiveFailures++
				logger.warn('Container inspect failed', {
					sessionId,
					containerId,
					error: String(err),
					consecutiveFailures,
				})
				if (consecutiveFailures >= MAX_CONSECUTIVE_INSPECT_FAILURES) {
					logger.error('Container inspect failed repeatedly, marking session failed', {
						sessionId,
						containerId,
					})
					await this.handleCompletion(sessionId, containerId, 1).catch((completionErr) => {
						logger.error('handleCompletion failed after inspect give-up', {
							sessionId,
							error: String(completionErr),
						})
					})
					return
				}
			}
			setTimeout(poll, 2000)
		}
		setTimeout(poll, 2000)
	}

	/** Session statuses that count as "the agent is still doing work". */
	private static readonly ACTIVE_SESSION_STATUSES = [
		'pending',
		'starting',
		'queued',
		'running',
		'snapshotting',
	] as const

	/**
	 * Session statuses that are already resolved (or mid-way through their own
	 * lifecycle path) — a session in one of these must never be reprocessed as
	 * newly-completing, whether the completion signal came from the local
	 * Docker exit watcher (`handleCompletion`) or from a remote agent-server
	 * (`markRemoteSessionComplete`).
	 */
	private static readonly TERMINAL_OR_TRANSITIONAL_STATUSES = [
		'completed',
		'failed',
		'timeout',
		'user_stopped',
		'paused',
		'snapshotting',
	] as const

	/**
	 * True if the actor has an active session other than `excludeSessionId`.
	 * Used to avoid clobbering agent-level `agentState` when one of several
	 * concurrent sessions transitions — the agent should only flip to a
	 * terminal/paused state once its last active session does.
	 */
	private async hasOtherActiveSessions(
		actorId: string,
		excludeSessionId: string,
	): Promise<boolean> {
		const [other] = await this.db
			.select({ id: sessions.id })
			.from(sessions)
			.where(
				and(
					eq(sessions.actorId, actorId),
					ne(sessions.id, excludeSessionId),
					inArray(sessions.status, SessionManager.ACTIVE_SESSION_STATUSES),
				),
			)
			.limit(1)
		return Boolean(other)
	}

	/**
	 * Move a live interactive session's workspace onto its next Claude
	 * subscription and return the slot moved to (or `null` if nothing moved).
	 * Deliberately does NOT relaunch the container — the running session keeps
	 * its old credentials, only the pointer moves so the NEXT session lands on
	 * the new subscription. The human is told exactly that.
	 */
	private async failOverInteractiveSession(
		sessionId: string,
		reason: string,
	): Promise<string | null> {
		if (!isClaudeFailoverEnabled()) return null

		const [session] = await this.db
			.select()
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)
		if (!session) return null

		const config = ((session.config as Record<string, unknown>) ?? {}) as Record<string, unknown>
		if (config.llm_route !== LLM_ROUTE_OAUTH) return null
		const failedSlot = config.llm_oauth_slot
		if (typeof failedSlot !== 'string') return null

		if (isAuthErrorAtAccessTokenExpiry(config, reason)) {
			logger.info('Session ended at access-token expiry, leaving the Claude slot as it is', {
				sessionId,
				slot: failedSlot,
				reason,
			})
			return null
		}

		const failover = await recordRuntimeClaudeOAuthFailover({
			db: this.db,
			workspaceId: session.workspaceId,
			actorId: session.actorId,
			reason,
			fromSlot: failedSlot,
			sourceSessionId: session.id,
		})
		if (failover.moved) return failover.slot

		if (failover.reason === 'exhausted') {
			await recordRuntimeClaudeOAuthBackupExhausted({
				db: this.db,
				workspaceId: session.workspaceId,
				actorId: session.actorId,
				reason,
				slot: failedSlot,
				sourceSessionId: session.id,
			})
		}
		return null
	}

	/**
	 * A session on the workspace Anthropic API key that ended on "Credit balance
	 * is too low" marks that key out of credit, so the route picker leaves it
	 * alone for a while (lib/api-key-credit-mark.ts). Other routes and other
	 * failures are none of its business.
	 */
	private async markApiKeyOutOfCreditOnExit(
		session: typeof sessions.$inferSelect,
		failureReason: { verbatim_output: string | null } | null,
	): Promise<void> {
		const config = ((session.config as Record<string, unknown>) ?? {}) as Record<string, unknown>
		if (config.llm_route !== LLM_ROUTE_API_KEY) return
		if (!isCreditBalanceLowText(failureReason?.verbatim_output ?? '')) return
		await markApiKeyOutOfCredit({ db: this.db, workspaceId: session.workspaceId })
	}

	private async maybeRetryClaudeOAuthOnNextSlot(params: {
		session: typeof sessions.$inferSelect
		failureReason: { provider: string; reason_code: string } | null
		stdoutTail: string
	}): Promise<void> {
		const { session, failureReason, stdoutTail } = params
		// Mirrors the session-start gate in resolveClaudeCredentialsWithFailover —
		// flipping the flag off must stop failover everywhere, not just at
		// session start. Without this, an operator using the flag as an
		// incident kill-switch would still see mid-session runtime failures
		// flip active_slot to backup and fire the failover event.
		if (!isClaudeFailoverEnabled()) return
		const config = ((session.config as Record<string, unknown>) ?? {}) as Record<string, unknown>
		if (config.llm_route !== LLM_ROUTE_OAUTH) return

		const reason = claudeRuntimeFailoverReason(failureReason, stdoutTail)
		if (!reason) return

		// Which subscription this session was actually running on. Whether
		// there is another one to fall over to is decided by that slot's
		// position in the workspace's chain (under a row lock, in
		// recordRuntimeClaudeOAuthFailover) rather than by the slot's name —
		// a workspace can hold more than two.
		const failedSlot = config.llm_oauth_slot
		if (typeof failedSlot !== 'string') return

		// A session whose container got no refresh token ends at its access
		// token's expiry with an auth error. The slot is healthy, so it is not
		// stamped auth_failed and the workspace stays on it.
		if (isAuthErrorAtAccessTokenExpiry(config, reason)) {
			logger.info('Session ended at access-token expiry, leaving the Claude slot as it is', {
				sessionId: session.id,
				slot: failedSlot,
				reason,
			})
			return
		}

		// One retry per failing session, however long the chain is: the retry
		// itself fails over again from its own slot if it has to.
		const [existingRetry] = await this.db
			.select({ id: sessions.id })
			.from(sessions)
			.where(
				and(
					eq(sessions.workspaceId, session.workspaceId),
					sql`${sessions.config}->>'claude_oauth_runtime_failover_retry_of' = ${session.id}`,
				),
			)
			.limit(1)
		if (existingRetry) return

		const failover = await recordRuntimeClaudeOAuthFailover({
			db: this.db,
			workspaceId: session.workspaceId,
			actorId: session.actorId,
			reason,
			fromSlot: failedSlot,
			sourceSessionId: session.id,
		})

		if (!failover.moved) {
			// `superseded` means another session already moved the workspace on
			// — nothing to say. Only a genuinely exhausted chain is reported.
			if (failover.reason !== 'exhausted') return
			await recordRuntimeClaudeOAuthBackupExhausted({
				db: this.db,
				workspaceId: session.workspaceId,
				actorId: session.actorId,
				reason,
				slot: failedSlot,
				sourceSessionId: session.id,
			})
			await this.insertSystemLog(
				session.id,
				reason === 'oauth_revoked'
					? 'The last connected Claude subscription is also unavailable (token revoked); no further Claude OAuth fallback is available'
					: 'The last connected Claude subscription also hit a usage limit; no further Claude OAuth fallback is available',
			)
			return
		}

		await this.insertSystemLog(
			session.id,
			reason === 'oauth_revoked'
				? 'The Claude subscription in use had its OAuth token revoked; retrying this session on the next connected subscription'
				: 'The Claude subscription in use hit a usage limit; retrying this session on the next connected subscription',
		)
		await startSession({
			workspaceId: session.workspaceId,
			actorId: session.actorId,
			callerKind: 'internal',
			actionPrompt: session.actionPrompt,
			config: {
				...config,
				llm_oauth_slot: failover.slot,
				claude_oauth_runtime_failover_retry_of: session.id,
			},
			triggerId: session.triggerId ?? undefined,
			createdBy: session.createdBy,
			autoStart: true,
			parentSessionId: session.id,
			// Carry the originating object forward onto the retry so its
			// terminal telemetry keeps the Criterion 3 context, otherwise a
			// session that fails over onto a fresh id would drop out of the
			// numerator.
			initiatedFromObjectId: session.initiatedFromObjectId,
			await: 'none',
		})
	}

	private async handleCompletion(
		sessionId: string,
		containerId: string,
		exitCode: number | null,
	): Promise<void> {
		const [session] = await this.db
			.select()
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)

		if (!session) return

		// Skip if already in a terminal or transitional state (avoid double-processing)
		if (
			(SessionManager.TERMINAL_OR_TRANSITIONAL_STATUSES as readonly string[]).includes(
				session.status,
			)
		)
			return

		try {
			// Push learnings back to S3
			const sessionData = this.activeSessions.get(sessionId)
			if (sessionData) {
				await this.agentStorage
					.pushAgentFiles(session.actorId, session.workspaceId, sessionId, sessionData.tempDir)
					.catch((err) =>
						logger.warn('Failed to push learnings', { sessionId, error: String(err) }),
					)
			}
		} catch (err) {
			logger.warn('Failed to push session files', { sessionId, error: String(err) })
		}

		// Extract token / cost usage from the tail of stdout and add it onto
		// the session's cumulative usage columns — additive because a session
		// that was paused earlier in its life already persisted that segment's
		// usage via accumulateSessionUsage(); overwriting here would silently
		// drop it. Codex and custom runtimes don't emit structured usage —
		// the helper returns null and the columns are left untouched. Parser
		// failures must never block the status update below, which is why
		// this is a separate try/catch'd write.
		const usage = await this.accumulateSessionUsage(sessionId)

		const stdoutTail = this.activeSessions.get(sessionId)?.stdoutTail ?? ''
		const classifiedFailureReason =
			exitCode !== null ? classifySessionExit(stdoutTail, exitCode) : null
		if (classifiedFailureReason) {
			logger.info('Session credit-exhaustion classified', {
				sessionId,
				reason_code: classifiedFailureReason.reason_code,
				provider: classifiedFailureReason.provider,
				exitCode,
			})
		}

		// §17.5: when credit exhaustion is classified AND the tail's reset banner
		// parses (source 3 in §17.2), persist the reset moment on sessions.retry_at
		// so session-retry-scheduler.ts can auto-retry. The parser reads the same
		// tail the classifier saw (companion-parser pattern, CTO note 4). Best-effort
		// —  a parse miss leaves retry_at NULL, which the scheduler treats as "no
		// retry" per §17.7. Skipped when the reaper turns retry_scheduler off via
		// FEATURE_RETRY_SCHEDULER=0 — the write is inert without the scheduler tick,
		// but we still gate here so the row's shape matches operator intent.
		const scheduledRetryAt = pickRetryAt(classifiedFailureReason)

		// A budget-stopped session's exit code (143, from the SIGTERM in
		// stopSession) carries no stdout signal for classifyCreditExhaustion to
		// find, so it would otherwise surface as a bare "exit code 143" — build
		// an equivalent failure_reason from the stop reason enforceRunningSessionBudget
		// recorded, so the agents page and chat UI show why the session actually stopped.
		const budgetStopReason = this.budgetStopped.get(sessionId)
		this.budgetStopped.delete(sessionId)
		const failureReason: SessionResultFailureReason | null =
			classifiedFailureReason ??
			(budgetStopReason
				? {
						provider: 'maskin',
						reason_code: 'plan_cap_exceeded',
						human_message: `Session stopped — ${budgetStopReason}.`,
						http_status: null,
						reset_at: null,
						verbatim_output: null,
					}
				: // A non-zero exit that nothing recognised is never saved bare: it gets an explicit
					// reason, and settleSession tells the owner. A stop someone asked for is not a death.
					exitCode !== null && exitCode !== 0 && !this.stopRequested.has(sessionId)
					? classifyUnclassifiedExit(stdoutTail)
					: null)
		const status = exitCode === 0 && !failureReason ? 'completed' : 'failed'
		// A stop the user asked for ends as user_stopped, not failed. A budget stop
		// also goes through stopSession (so it sits in stopRequested too) but it is
		// a failure with a reason (the chat toast keys on failed plus
		// plan_cap_exceeded), so it keeps the failed mapping.
		const userStopped =
			status === 'failed' && !budgetStopReason && this.stopRequested.has(sessionId)

		// SSE clients subscribed to /logs/stream rely on the "Session
		// completed|failed|stopped|timed out|paused" system log to emit their `done`
		// event and close. If the settle below throws, subscribers would sit
		// in the 30s keep-alive loop indefinitely — so swallow persistence
		// errors here and always attempt the terminal system log.
		try {
			// The learnings were pushed above and the exit watcher owns the container
			// teardown below, so settle only writes the row, the event and telemetry.
			await settleSession(
				sessionId,
				{
					kind: userStopped ? 'stop' : status === 'completed' ? 'complete' : 'fail',
					classification: classifyExit({ userStopped, status, failureReason }),
					source: 'sandbox-exit',
					exitCode: exitCode ?? undefined,
					failureReason: failureReason ?? undefined,
					retryAt: scheduledRetryAt ?? undefined,
				},
				this.buildSettleDeps({ skipStop: true, skipPush: true }),
			)
		} catch (err) {
			logger.error('Failed to settle session in handleCompletion', {
				sessionId,
				status,
				error: String(err),
			})
		}

		// Sync agentState on the actor so the agents overview reflects terminal status.
		// completed or user_stopped → idle (nothing needs attention), failed → failed
		// (needs attention). Skip if the agent still has other active sessions, so one
		// finishing session doesn't prematurely flip an agent that's still working.
		try {
			if (!(await this.hasOtherActiveSessions(session.actorId, sessionId))) {
				await this.db
					.update(actors)
					.set({
						agentState: status === 'completed' || userStopped ? 'idle' : 'failed',
						agentStateUpdatedAt: new Date(),
						updatedAt: new Date(),
					})
					.where(eq(actors.id, session.actorId))
			}
		} catch (err) {
			logger.warn('Failed to sync agentState after session completion', {
				sessionId,
				error: String(err),
			})
		}

		// G1: emit `agent_session_completed` dev-side with the workspace-skill
		// provisioning counts recorded at session start (+ any staging report).
		// See `trackAgentSessionCompletedWithSkills` for why this rides alongside
		// the frontend emission rather than replacing it. Fire-and-forget; a
		// PostHog outage must not block the terminal path. A user stop has no
		// outcome in that event's vocabulary; settle's unified event carries it.
		if (!userStopped) {
			void this.emitCompletedWithSkills(session, status)
		}

		if (status === 'failed' && !userStopped && endsInClaudeAuthDeath(stdoutTail)) {
			reportClaudeSessionAuthDeath({
				sessionId,
				workspaceId: session.workspaceId,
				config: session.config as Record<string, unknown> | null,
				startedAt: session.startedAt,
			})
		}

		if (status === 'failed' && !userStopped) {
			await this.markApiKeyOutOfCreditOnExit(session, failureReason)
			await this.maybeRetryClaudeOAuthOnNextSlot({ session, failureReason, stdoutTail }).catch(
				(err) =>
					logger.warn('Failed to retry Claude OAuth session on backup', {
						sessionId,
						error: String(err),
					}),
			)
		}

		// Ship-metric emit. If this session belongs to a managed-marketplace actor
		// (carries `metadata.installed_loop_id`), claim the per-(workspace,
		// install, UTC day) idempotency slot and emit `loop_active_day` to
		// PostHog when the claim is won. Both the lookup and the emit are
		// best-effort — analytics failures must not affect the completion
		// path that downstream watchdogs and SSE clients depend on.
		await this.maybeEmitLoopActiveDay(session.actorId, session.workspaceId).catch((err) => {
			logger.warn('Failed loop_active_day emit', { sessionId, error: String(err) })
		})

		// A new outside workspace's first routine: its result becomes a chat and a For You card.
		// Never throws, and a session with no trigger returns at once.
		if (status === 'completed' && session.triggerId) {
			await recordFirstRoutineResult(this.db, sessionId)
		}

		const llmRoute = (session.config as Record<string, unknown>)?.llm_route
		if (llmRoute === LLM_ROUTE_MASKIN_PLAN && usage) {
			capturePosthogEvent('maskin_plan_session_completed', session.workspaceId, {
				actor_id: session.actorId,
				session_id: sessionId,
				input_tokens: usage.inputTokens ?? 0,
				output_tokens: usage.outputTokens ?? 0,
				total_cost_usd: usage.totalCostUsd ?? 0,
				duration_ms: usage.durationMs ?? 0,
				status: userStopped ? 'user_stopped' : status,
			}).catch((err) => {
				logger.warn('Failed maskin_plan_session_completed PostHog emit', {
					sessionId,
					error: String(err),
				})
			})
		}

		const terminalLog = `Session ${userStopped ? 'stopped' : status} with exit code ${exitCode}`
		try {
			await this.insertSystemLog(sessionId, terminalLog)
		} catch (err) {
			logger.error('Failed to write terminal system log — SSE clients may hang', {
				sessionId,
				status,
				error: String(err),
			})
			// Last-ditch fan-out: synthesize a log event on the bus so SSE
			// subscribers see `done` even when DB insert is failing. The log id
			// is synthetic (negative) so it can't collide with real rows.
			this.emit('log', {
				sessionId,
				logId: -Date.now(),
				stream: 'system',
				data: terminalLog,
			})
		}

		this.stopRequested.delete(sessionId)
		const endReason: RuntimeEndReason = userStopped
			? 'user_stopped'
			: status === 'completed'
				? 'completed'
				: failureReason
					? 'irrecoverable'
					: 'failed'
		this.telemetry.recordSessionEnded({
			sessionId,
			endReason,
			durationMs: elapsedMs(session.startedAt, session.createdAt),
			agentServerUrl: LOCAL_RUNTIME_BUCKET,
			contextObjectId: session.initiatedFromObjectId,
		})

		// Clear active session link on object
		await this.clearActiveSession(sessionId)

		// Snapshot the full /agent/ workspace before removing the container so a
		// continuation session can restore it via sourceSessionId. Non-fatal.
		await this.snapshotWorkspaceAfterExit(sessionId, containerId).catch((err) =>
			logger.warn('Failed to snapshot workspace after exit', {
				sessionId,
				containerId,
				error: String(err),
			}),
		)

		// Cleanup
		this.containers.detachStdin(sessionId)
		await this.containers
			.remove(containerId)
			.catch((err) =>
				logger.warn('Failed to remove container', { sessionId, containerId, error: String(err) }),
			)
		await this.cleanupSession(sessionId)

		logger.info(`Session ${status}: ${sessionId}`, { exitCode })

		// Start next queued session if capacity is available
		await this.drainQueue(session.workspaceId).catch((err) =>
			logger.error('Failed to drain queue after completion', { error: String(err) }),
		)
	}

	/**
	 * If the completing session's actor is part of a managed-marketplace install
	 * (carries `metadata.installed_loop_id`), claim today's idempotency
	 * slot and emit `loop_active_day`. Returns silently when the actor isn't
	 * a managed install or when today has already been claimed for that
	 * install — both are normal no-ops.
	 */
	private async maybeEmitLoopActiveDay(actorId: string, workspaceId: string): Promise<void> {
		const [actor] = await this.db
			.select({ metadata: actors.metadata })
			.from(actors)
			.where(eq(actors.id, actorId))
			.limit(1)

		const meta = (actor?.metadata as Record<string, unknown> | null) ?? null
		const installedLoopId = meta?.installed_loop_id
		if (typeof installedLoopId !== 'string' || installedLoopId.length === 0) return

		const utcDay = utcDayString()
		const claim = await claimLoopActiveDay(this.db, installedLoopId, utcDay)
		if (!claim) return

		// Guard against a misaligned actor metadata (workspace_id mismatch is
		// not expected but can happen if an install row was deleted while a
		// session was still in flight). The emitted workspace_id is the one
		// stored on the install row, which is the canonical join key for
		// PostHog's Synthesizer.
		if (claim.workspaceId !== workspaceId) {
			logger.warn('loop_active_day workspace mismatch', {
				actorWorkspace: workspaceId,
				installWorkspace: claim.workspaceId,
				installedLoopId,
			})
		}

		await trackLoopActiveDay({
			installedLoopId: claim.installedLoopId,
			loopId: claim.loopId,
			loopSlug: claim.loopSlug,
			workspaceId: claim.workspaceId,
			utcDay,
		})

		logger.info('loop_active_day emitted', {
			installedLoopId: claim.installedLoopId,
			workspaceId: claim.workspaceId,
			utcDay,
		})
	}

	/**
	 * Fire-and-forget wrapper around `debitCreditForSession` for a completed
	 * maskin_plan session. Fetches the workspace's current billing settings
	 * (they may have changed since the session started) and never throws —
	 * a credit-debit failure must not affect session completion, which
	 * downstream watchdogs and SSE clients depend on.
	 */
	private async debitCreditIfApplicable(
		workspaceId: string,
		actorId: string,
		sessionId: string,
	): Promise<void> {
		try {
			const [ws] = await this.db
				.select({ settings: workspaces.settings })
				.from(workspaces)
				.where(eq(workspaces.id, workspaceId))
				.limit(1)
			const wsSettings = (ws?.settings as WorkspaceSettings) ?? {}
			await debitCreditForSession({ db: this.db, workspaceId, sessionId, actorId, wsSettings })
		} catch (err) {
			logger.error('Failed to debit usage credits', { sessionId, workspaceId, error: String(err) })
		}
	}

	/**
	 * Loads the two inputs the cost resolver needs off the session row: the
	 * route the session was dispatched under (`config.llm_route`) and the
	 * model name recorded for it. Both are written at dispatch time. One
	 * query, shared by the sessionId-only callsites —
	 * `enforceRunningSessionBudget` already holds the session row and reads
	 * the fields directly instead.
	 */
	private async loadSessionRouteAndModel(
		sessionId: string,
	): Promise<{ route: string; modelName: string | null }> {
		const [row] = await this.db
			.select({ config: sessions.config, modelName: sessions.modelName })
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)
		const config = ((row?.config as Record<string, unknown>) ?? {}) as Record<string, unknown>
		return {
			route: typeof config.llm_route === 'string' ? config.llm_route : '',
			modelName: row?.modelName ?? null,
		}
	}

	/**
	 * Parses usage from the session's log tail (same source `handleCompletion`
	 * uses) and adds it onto the session's cumulative usage columns. Additive,
	 * not overwriting: a paused-then-resumed session launches a fresh CLI
	 * process per segment, and each segment's `result` event only reports
	 * that segment's own usage — overwriting would silently drop whatever was
	 * already accumulated from earlier segments. Called on both pause and
	 * completion so `getWorkspacePlanUsdCentsUsage` (which sums these columns
	 * for cap/billing display) reflects cost incurred even when a session
	 * never reaches a terminal 'completed' status — pausing is the common
	 * case for interactive sessions sitting idle between turns.
	 *
	 * The USD figure written is the resolver's (`resolveSessionCostUsd`), not
	 * the CLI's `total_cost_usd` — a maskin_plan session's CLI cost is priced
	 * against Anthropic's rate card even though it runs through OpenRouter.
	 *
	 * Returns the parsed segment (not the new cumulative total, and not
	 * necessarily persisted if the DB write failed) so callers can log it;
	 * returns null when no usage could be parsed (e.g. Codex/custom runtimes
	 * that emit no structured usage).
	 */
	private async accumulateSessionUsage(
		sessionId: string,
		opts: { live?: boolean } = {},
	): Promise<SessionUsage | null> {
		let usage: SessionUsage | null = null
		let tokensOnly = false
		let watermark: { logId: number; cliCost: number } | null = null
		let previousWatermarkLogId: number | null = null
		try {
			// A live (per-turn) write runs inside the log-ingest loop that `logsDrained`
			// represents, so waiting on it would only burn the timeout.
			const drained = opts.live ? undefined : this.activeSessions.get(sessionId)?.logsDrained
			if (drained) {
				await Promise.race([
					drained,
					new Promise<void>((resolve) => setTimeout(resolve, SessionManager.LOGS_DRAIN_TIMEOUT_MS)),
				])
			}
			// Add only the `result` envelopes the row does not hold yet. A per-turn write
			// (recordTurnUsage) may already have saved the earlier turns, and a pause saved
			// an earlier segment; the watermark on the row says where counting resumes.
			const [counted] = await this.db
				.select({
					logId: sessions.usageCountedLogId,
					cliCost: sessions.usageCountedCliCost,
				})
				.from(sessions)
				.where(eq(sessions.id, sessionId))
				.limit(1)
			previousWatermarkLogId = counted?.logId ?? null
			const uncounted = await sumUncountedResultUsage(this.db, sessionId, {
				logId: previousWatermarkLogId,
				cliCost: counted?.cliCost != null ? Number(counted.cliCost) : null,
			})
			if (uncounted) {
				usage = uncounted.usage
				watermark = uncounted.watermark
			} else if (previousWatermarkLogId === null && !opts.live) {
				// Nothing was ever counted and no envelope is in the logs yet: the in-memory
				// tail may hold one that is not flushed, and a run killed at the wall-time
				// ceiling has none, so fall back to the tokens the assistant messages reported.
				const tail = this.activeSessions.get(sessionId)?.stdoutTail
				if (tail) usage = parseUsageFromLogChunks([tail])
				if (!usage) {
					usage = await sumAssistantUsage(this.db, sessionId)
					tokensOnly = usage !== null
				}
			}
		} catch (err) {
			logger.warn('Failed to parse usage from session logs', { sessionId, error: String(err) })
		}
		if (!usage) return null

		// Resolve the true USD cost for this segment before it is added to the
		// cumulative column: for a maskin_plan session the CLI's own
		// `total_cost_usd` is Anthropic-priced and wrong. Best-effort — a
		// lookup failure falls back to the CLI figure rather than losing the
		// segment's cost entirely.
		// A tokens-only segment (no `result` envelope) skips this: it has no
		// reported cost, and pricing its tokens here would be a guess.
		let resolvedCostUsd = usage.totalCostUsd
		try {
			if (!tokensOnly) {
				const { route, modelName } = await this.loadSessionRouteAndModel(sessionId)
				resolvedCostUsd = await resolveSessionCostUsd({ route, modelName, usage })
			}
		} catch (err) {
			logger.warn('Failed to resolve session cost, using CLI-reported cost', {
				sessionId,
				error: String(err),
			})
		}

		try {
			const updated = await this.db
				.update(sessions)
				.set({
					totalCostUsd:
						resolvedCostUsd != null
							? sql`COALESCE(${sessions.totalCostUsd}, 0) + ${resolvedCostUsd}`
							: undefined,
					inputTokens:
						usage.inputTokens != null
							? sql`COALESCE(${sessions.inputTokens}, 0) + ${usage.inputTokens}`
							: undefined,
					outputTokens:
						usage.outputTokens != null
							? sql`COALESCE(${sessions.outputTokens}, 0) + ${usage.outputTokens}`
							: undefined,
					cacheCreationInputTokens:
						usage.cacheCreationInputTokens != null
							? sql`COALESCE(${sessions.cacheCreationInputTokens}, 0) + ${usage.cacheCreationInputTokens}`
							: undefined,
					cacheReadInputTokens:
						usage.cacheReadInputTokens != null
							? sql`COALESCE(${sessions.cacheReadInputTokens}, 0) + ${usage.cacheReadInputTokens}`
							: undefined,
					durationMs:
						usage.durationMs != null
							? sql`COALESCE(${sessions.durationMs}, 0) + ${usage.durationMs}`
							: undefined,
					usageCountedLogId: watermark?.logId,
					usageCountedCliCost: watermark ? String(watermark.cliCost) : undefined,
					updatedAt: new Date(),
				})
				// Terminal rows are final: every caller writes before it settles the
				// row (or, for pause, on a non-terminal 'paused' row), so a write that
				// finds a terminal status is a late straggler and must not add cost.
				// The watermark compare-and-set is what stops two writers adding the same
				// envelopes: the loser finds the watermark moved and adds nothing.
				.where(
					and(
						eq(sessions.id, sessionId),
						notInArray(sessions.status, [...TERMINAL_STATUSES]),
						watermark
							? sql`${sessions.usageCountedLogId} IS NOT DISTINCT FROM ${previousWatermarkLogId}`
							: undefined,
					),
				)
				.returning({ id: sessions.id })
			if (watermark && updated.length === 0) return null
		} catch (err) {
			logger.error('Failed to persist accumulated session usage', { sessionId, error: String(err) })
		}

		return usage
	}

	/**
	 * Saves one turn's tokens and cost onto the session row as soon as its `result`
	 * envelope lands, so a chat that is still running shows its usage live instead of
	 * zero until it settles. Every settle path adds only what the row's usage watermark
	 * says is not counted yet (accumulateSessionUsage), so this never double-counts.
	 *
	 * Credits are still debited at settle; this only moves the displayed usage. Never
	 * throws: a usage hiccup must not break log ingest.
	 */
	private async recordTurnUsage(sessionId: string, chunk: string): Promise<void> {
		if (!chunk.includes('"type":"result"')) return
		try {
			const usage = await this.accumulateSessionUsage(sessionId, { live: true })
			if (!usage) return
			const [row] = await this.db
				.select({ workspaceId: sessions.workspaceId, actorId: sessions.actorId })
				.from(sessions)
				.where(eq(sessions.id, sessionId))
				.limit(1)
			if (!row) return
			// A step event, not a lifecycle one: the web app refetches the session lists and
			// the usage block on any session event, while the live-activity fan-out treats
			// `session_updated` as a throttled step change.
			await recordEvent(this.db, {
				workspaceId: row.workspaceId,
				actorId: row.actorId,
				action: 'session_updated',
				entityType: 'session',
				entityId: sessionId,
				data: {},
			})
		} catch (err) {
			logger.warn('Failed to record per-turn session usage', { sessionId, error: String(err) })
		}
	}

	/**
	 * Reads the window size from a session's stdout and hands each closed turn to chat rotation.
	 * Runs after the turn finalizer, so the turn's reply is already in the chat when rotation
	 * looks. With rotation off it only records the reading for the session-completed event. A
	 * background session (no turns) that compacts in a loop is stopped, when rotation is on.
	 * Never throws: a fault here must not break log ingest.
	 */
	private async observeTurnSize(sessionId: string, chunk: string): Promise<void> {
		try {
			let observer = this.turnSizeObservers.get(sessionId)
			if (!observer) {
				observer = new TurnSizeObserver()
				this.turnSizeObservers.set(sessionId, observer)
			}
			for (const reading of observer.feed(chunk)) {
				await this.chatRotation.onTurn(sessionId, reading)
			}
			if (
				observer.pendingCompactions >= SessionManager.BACKGROUND_COMPACTION_STOP &&
				chatRotationEnabled() &&
				!this.compactionLoopStopped.has(sessionId)
			) {
				await this.stopCompactionLoop(sessionId)
			}
		} catch (err) {
			logger.warn('Failed to read the turn size', { sessionId, error: String(err) })
		}
	}

	/** Stops a background session that keeps compacting. A chat is restarted by rotation instead. */
	private async stopCompactionLoop(sessionId: string): Promise<void> {
		const [session] = await this.db
			.select()
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)
		this.compactionLoopStopped.add(sessionId)
		if (!session || session.status !== 'running' || session.conversationId) return
		recordSessionContextSize(sessionId, { endCause: 'compaction_failed' })
		logger.warn('Stopping a background session that keeps compacting', { sessionId })
		await this.insertSystemLog(
			sessionId,
			'Session stopped: its context kept filling up and compacting.',
		).catch(() => {})
		await this.stopSession(sessionId).catch((err) =>
			logger.error('Failed to stop a compacting session', { sessionId, error: String(err) }),
		)
	}

	/**
	 * Closes a chat session for rotation: saves what the next seed needs on the row, then closes
	 * it as an idle chat is closed, so the next message starts a fresh session. The rotated event
	 * goes out only when this call is the one that closed the session.
	 */
	private async closeSessionForRotation(
		session: typeof sessions.$inferSelect,
		record: RotationRecord,
	): Promise<void> {
		await this.db
			.update(sessions)
			.set({
				config: sql`coalesce(${sessions.config}, '{}'::jsonb) || ${JSON.stringify({ rotation: record })}::jsonb`,
			})
			.where(eq(sessions.id, session.id))
		const closed = await this.completeIdleChatSession(session, { rotated: true })
		if (!closed) return
		const route = (session.config as { llm_route?: unknown } | null)?.llm_route
		void trackChatSessionRotated({
			workspaceId: session.workspaceId,
			agentId: session.actorId,
			reason: record.reason,
			route: typeof route === 'string' ? route : null,
			sizeBucket: record.sizeBucket,
			handoff: record.handoff,
		})
	}

	/** Holds this launch's session-start event until its first turn has run. */
	private holdLaunchStartEvent(
		sessionId: string,
		props: Parameters<typeof trackAgentSessionStartedWithPrompt>[0],
	): void {
		// A launch whose teardown never ran still owes its event: send it empty.
		this.flushLaunchStartEvent(sessionId)
		this.pendingLaunchStarts.set(sessionId, { props, observer: new FirstCallObserver() })
	}

	/** Sends a held event with the first-call fields empty. A no-op once it has gone out. */
	private flushLaunchStartEvent(sessionId: string): void {
		const pending = this.pendingLaunchStarts.get(sessionId)
		if (!pending) return
		this.pendingLaunchStarts.delete(sessionId)
		void trackAgentSessionStartedWithPrompt({
			...pending.props,
			startPrompt: pending.observer.startPromptSize,
		})
	}

	/**
	 * Feeds stdout to the launch's first-call observer and sends the held
	 * session-start event, with the first-call size on it, when the first turn's
	 * `result` arrives. Sync and cheap on the hot path: no pending launch, no work.
	 */
	private observeFirstCallSize(sessionId: string, chunk: string): void {
		const pending = this.pendingLaunchStarts.get(sessionId)
		if (!pending) return
		let first: FirstTurnResult | null
		try {
			first = pending.observer.feed(chunk)
		} catch (err) {
			logger.warn('Failed to read first-call size', { sessionId, error: String(err) })
			return
		}
		if (!first) return
		this.pendingLaunchStarts.delete(sessionId)
		void this.emitLaunchStartWithFirstCall(sessionId, pending, first).catch((err) =>
			logger.warn('Failed to emit first-call size', { sessionId, error: String(err) }),
		)
	}

	private async emitLaunchStartWithFirstCall(
		sessionId: string,
		pending: PendingLaunchStart,
		first: FirstTurnResult,
	): Promise<void> {
		// Only a recorded cost goes on the event (resolveRecordedCostUsd): the CLI's
		// figure on a route that reaches Anthropic, or tokens times a published price.
		// A custom endpoint with no price, or a maskin_plan session with no priced
		// model, leaves it empty: the session row's own fallbacks are estimates.
		let firstTurnCostUsd: number | null = null
		try {
			const { route, modelName } = await this.loadSessionRouteAndModel(sessionId)
			firstTurnCostUsd = await resolveRecordedCostUsd({
				route,
				modelName,
				usage: { ...first.resultUsage, durationMs: null },
			})
		} catch (err) {
			logger.warn('Failed to price the first turn, leaving its cost empty', {
				sessionId,
				error: String(err),
			})
		}
		await trackAgentSessionStartedWithPrompt({
			...pending.props,
			firstCall: { ...first.size, firstTurnCostUsd },
			startPrompt: pending.observer.startPromptSize,
		})
	}

	/**
	 * Mid-session budget check for one running maskin_plan session. Called
	 * from the watchdog every ~60s for every running maskin_plan session.
	 *
	 * Cap/credit enforcement everywhere else in this file only runs at
	 * session *dispatch* (`checkPlanCap`) — once a session is greenlit it
	 * runs to completion with no further check. That's fine for short
	 * sessions, but interactive sessions are explicitly exempt from the
	 * idle auto-pause above (item 3, "long-lived by design") and can run
	 * for the full 2h timeout, sending many turns' worth of tokens with a
	 * workspace that has little or no credit balance left the entire time.
	 *
	 * Combines the workspace's already-persisted usage from other sessions
	 * (`getWorkspacePlanUsdCentsUsage`, which reads this session's own
	 * totalCostUsd/inputTokens/outputTokens columns too, which `recordTurnUsage`
	 * fills turn by turn) with a scan of the results of *this* session that are
	 * not saved on its row yet (`sumUncountedResultUsage`). Nothing is written
	 * here — when the session stops, `handleCompletion` →
	 * `accumulateSessionUsage` + `debitCreditIfApplicable` record and bill it
	 * exactly as normal.
	 *
	 * Stops the session once its own overage would cost *more than* the
	 * remaining credit balance — not just once the balance hits exactly
	 * zero — so a session that's already over cap doesn't burn through the
	 * last few cents over its entire remaining runtime before the debit
	 * finally catches up with it.
	 */
	private async enforceRunningSessionBudget(session: typeof sessions.$inferSelect): Promise<void> {
		if (!session.containerId) return

		const [ws] = await this.db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, session.workspaceId))
			.limit(1)
		const wsSettings = (ws?.settings as WorkspaceSettings) ?? {}
		const billing = wsSettings.billing
		// Every plan the Maskin-funded route serves has a cap: trial, Starter, Pro, Team and
		// Ultra. A workspace with no billing block is on the trial. Enterprise has none.
		const plan = (billing?.plan ?? 'trial') as MaskinPlan

		const capCents = getWorkspacePlanCap(wsSettings)
		if (capCents === null) return

		const periodStartMs = usageWindowStartMs(
			plan,
			typeof billing?.period_start === 'number' ? billing.period_start * 1000 : undefined,
		)
		const [persistedUsedCents, liveUsage] = await Promise.all([
			getWorkspacePlanUsdCentsUsage(this.db, session.workspaceId, periodStartMs),
			// Only this session's results not yet saved on its row: the saved ones are already in
			// the persisted figure above, so a full scan would count every earlier turn twice.
			sumUncountedResultUsage(this.db, session.id, {
				logId: session.usageCountedLogId ?? null,
				cliCost: session.usageCountedCliCost != null ? Number(session.usageCountedCliCost) : null,
			}).then((r) => r?.usage ?? null),
		])
		// Route-aware cost, not the live scan's own reported figure: only
		// maskin_plan sessions reach this check (the watchdog query filters on
		// the route), and their CLI-reported `total_cost_usd` is priced against
		// Anthropic's rate card. The resolver also owns the never-silent-zero
		// fallback to the legacy token rate, so a session with usage but no
		// published price still bills.
		const liveCostUsd = liveUsage
			? await resolveSessionCostUsd({
					route: ((session.config as Record<string, unknown>)?.llm_route as string) ?? '',
					modelName: session.modelName,
					usage: liveUsage,
				})
			: null
		const liveCents = liveCostUsd && liveCostUsd > 0 ? liveCostUsd * 100 : 0
		const totalUsedCents = persistedUsedCents + ceilCents(liveCents)
		if (totalUsedCents < capCents) return

		// Same rule as checkPlanCap: at 100% the session stops unless the workspace still holds
		// a credit balance that covers the overage. The wording is the same either way.
		const stopReason = 'your plan is used up'
		if (canUseCreditBalance(plan, billing)) {
			// What this session will be charged when it ends, by the same rule as the debit
			// (`chargeableOverageCents`): its own spend since it was last billed, capped at the
			// overage still unbilled. Comparing the whole period overage with the balance would
			// count overage that was never charged (and never will be) and stop a session that
			// the balance covers.
			const [accountedCents, billedCents] = await Promise.all([
				getAccountedOverageCents(this.db, session.workspaceId, periodStartMs),
				getSessionBilledCents(this.db, session.id),
			])
			const costCentsNeeded = chargeableOverageCents({
				usedCents: totalUsedCents,
				capCents,
				accountedCents,
				ownSpendCents: Math.ceil(sessionUsageCents(session) + liveCents) - billedCents,
			})
			if (costCentsNeeded <= creditBalanceCents(billing)) return
		}

		logger.warn('Stopping running session over budget', {
			sessionId: session.id,
			workspaceId: session.workspaceId,
			totalUsedCents,
			capCents,
			reason: stopReason,
		})
		const limitPeriodEnd = effectivePeriodEnd(
			periodStartMs,
			typeof billing?.period_end === 'number' ? billing.period_end * 1000 : undefined,
		)
		void trackPlanLimitReached({
			workspaceId: session.workspaceId,
			plan,
			periodEnd: limitPeriodEnd,
			usedCents: totalUsedCents,
			capCents,
			readTokens: () => getWorkspacePlanTokenUsage(this.db, session.workspaceId, periodStartMs),
		})
		void notifyPlanLimitReached({
			db: this.db,
			workspaceId: session.workspaceId,
			plan,
			periodEnd: limitPeriodEnd,
			personStarted: (session.config as Record<string, unknown> | null)?.start_reason === 'person',
		})
		await this.insertSystemLog(session.id, `Session stopped: ${stopReason}.`).catch((err) =>
			logger.warn('Failed to write budget-stop system log', {
				sessionId: session.id,
				error: String(err),
			}),
		)
		await recordEvent(this.db, {
			workspaceId: session.workspaceId,
			actorId: session.actorId,
			action: 'session_budget_stopped',
			entityType: 'session',
			entityId: session.id,
			data: { total_used_usd_cents: totalUsedCents, cap_usd_cents: capCents, reason: stopReason },
		}).catch((err) =>
			logger.warn('Failed to insert session_budget_stopped event', {
				sessionId: session.id,
				error: String(err),
			}),
		)
		this.budgetStopped.set(session.id, stopReason)
		await this.stopSession(session.id).catch((err) =>
			logger.error('Failed to stop over-budget session', {
				sessionId: session.id,
				error: String(err),
			}),
		)
	}

	/**
	 * True when the newest real message in this session's conversation was
	 * authored by someone other than the session's agent — the agent was asked
	 * something and never replied. A conversation session dying in that state
	 * is a mid-turn interruption, not a conversation that naturally went idle:
	 * it must close as `timeout`, the status use-conversation-activity.ts keys
	 * its "send another message to continue" notice on. Closing it as
	 * `completed` would erase the only signal the waiting user gets.
	 */
	private async hasUnansweredConversationTurn(
		session: typeof sessions.$inferSelect,
	): Promise<boolean> {
		if (!session.conversationId) return false
		const [newest] = await this.db
			.select({ actorId: messages.actorId })
			.from(messages)
			.where(and(eq(messages.conversationId, session.conversationId), eq(messages.kind, 'message')))
			.orderBy(desc(messages.id))
			.limit(1)
		return newest !== undefined && newest.actorId !== session.actorId
	}

	/**
	 * True when this session has spoken in its conversation and every one of
	 * those messages is a turn that failed with "Credit balance is too low" (the
	 * turn finalizer tags them). Such a chat never did any work, so closing it as
	 * `completed` makes a dead key look like a quiet session. One real reply, by
	 * the final-output path or by the chat tool, is enough to keep it completed.
	 */
	private async onlyCreditErrorTurns(session: typeof sessions.$inferSelect): Promise<boolean> {
		const [counts] = await this.db
			.select({
				total: sql<number>`count(*)::int`,
				creditFailed: sql<number>`(count(*) FILTER (WHERE (${messages.metadata}->'final_output'->>'credit_balance_low') = 'true'))::int`,
			})
			.from(messages)
			.where(
				and(
					eq(messages.sessionId, session.id),
					eq(messages.actorId, session.actorId),
					eq(messages.kind, 'message'),
				),
			)
		return (counts?.total ?? 0) > 0 && counts?.total === counts?.creditFailed
	}

	/**
	 * Gracefully closes an idle interactive conversation session as
	 * `completed`. The row is CAS-flipped to terminal BEFORE the container
	 * teardown, so the local exit watcher (`handleCompletion`) and a remote
	 * agent-server `/complete` report both see a terminal status and skip
	 * reprocessing — neither can re-mark the session failed afterwards. A CAS
	 * miss (something else already transitioned the row) is a silent no-op.
	 */
	private async completeIdleChatSession(
		session: typeof sessions.$inferSelect,
		opts: { rotated?: boolean } = {},
	): Promise<boolean> {
		// A session that went quiet with an unanswered message is wedged
		// mid-turn, not idle — leave it for the hard timeout reaper, which
		// closes it as `timeout` so the chat UI surfaces the interruption.
		if (await this.hasUnansweredConversationTurn(session)) return false
		const now = new Date()
		// Save the usage first, as the timeout close does: the terminal row is final
		// for usage writes, and the settle below reads these totals for its
		// $ai_generation event. Must run before cleanupSession() clears the tail.
		await this.accumulateSessionUsage(session.id)
		// settleSession is the only writer of terminal sessions.status. Route
		// the flip through it AND fold the previously-inline pushAgentFiles /
		// stopSandbox into its post-commit callbacks per §3.1 (folded from
		// what used to be a mid-function inline `pushAgentFiles` at :3552 and
		// a per-host `client.stopSession` / `containers.stop` branch below).
		//
		// A chat whose every turn failed on a dead key ends as failed, with the
		// reason the agents page shows, instead of passing as a quiet session.
		const creditFailure = (await this.onlyCreditErrorTurns(session))
			? classifyCreditExhaustion(CREDIT_BALANCE_LOW_BANNER, { includeAmbiguousSignals: false })
			: null
		const settled = await settleSession(
			session.id,
			creditFailure
				? {
						kind: 'fail',
						classification: classifyExit({
							userStopped: false,
							status: 'failed',
							failureReason: creditFailure,
						}),
						reason: creditFailure.human_message,
						resultText: 'Every turn failed with a credit error — session closed',
						failureReason: creditFailure,
						source: 'idle-watcher',
					}
				: {
						kind: 'complete',
						classification: 'agent_completed',
						source: 'idle-watcher',
						resultText: opts.rotated
							? 'Chat restarted with a handoff note — session closed'
							: 'Conversation went idle — session closed',
					},
			this.buildSettleDeps(),
		)
		if (settled.alreadySettled) return false

		logger.info(`Completing idle chat session: ${session.id}`, {
			conversationId: session.conversationId,
		})

		// Local container-remove is not covered by settleSession's stopSandbox
		// callback (which only stops the sandbox — remove is a docker-specific
		// finalisation step). Keep it here so the container row does not linger.
		if (!session.agentServerId && session.containerId) {
			await this.containers.remove(session.containerId).catch((err) =>
				logger.warn('Failed to remove idle chat container', {
					sessionId: session.id,
					containerId: session.containerId,
					error: String(err),
				}),
			)
		}

		// Only sync the agent to idle if this was its last active session.
		if (!(await this.hasOtherActiveSessions(session.actorId, session.id))) {
			await this.db
				.update(actors)
				.set({ agentState: 'idle', agentStateUpdatedAt: now, updatedAt: now })
				.where(eq(actors.id, session.actorId))
				.catch((err) =>
					logger.warn('Failed to sync agentState after idle chat close', {
						sessionId: session.id,
						error: String(err),
					}),
				)
		}

		// session_completed audit event is emitted by settleSession above
		// (buildEventData records `classification` + `source`), so no extra
		// recordEvent call here.

		this.telemetry.recordSessionEnded({
			sessionId: session.id,
			endReason: creditFailure ? 'failed' : 'completed',
			durationMs: elapsedMs(session.startedAt, session.createdAt),
			agentServerUrl: LOCAL_RUNTIME_BUCKET,
			contextObjectId: session.initiatedFromObjectId,
		})

		// The prefix must stay 'Session completed' or 'Session failed' — the SSE
		// /logs/stream endpoint matches it to emit its `done` event
		// (TERMINAL_SYSTEM_LOGS in routes/sessions.ts).
		await this.insertSystemLog(
			session.id,
			creditFailure
				? 'Session failed — every turn hit a credit error'
				: opts.rotated
					? 'Session completed — chat restarted in a fresh session'
					: 'Session completed — conversation idle',
		).catch((err) =>
			logger.warn('Failed to write idle chat close system log', {
				sessionId: session.id,
				error: String(err),
			}),
		)

		await this.clearActiveSession(session.id)
		await this.cleanupSession(session.id)

		await this.drainQueue(session.workspaceId).catch((err) =>
			logger.error('Failed to drain queue after idle chat close', { error: String(err) }),
		)
		return true
	}

	/**
	 * Ends a helper session (one an agent started from a chat, config.stop_on_result)
	 * once it has returned its result. A helper runs interactively so it can ask
	 * the person a question, but an interactive session never exits on its own;
	 * without this it would sit idle, holding a container, until the timeout.
	 *
	 * Settled through settleSession like any other end, so the row reads
	 * completed (or failed), `notify_on_complete` still sends the result back to
	 * the agent that started it, and `wait: true` callers see it finish.
	 *
	 * `retry: false` keeps the failure reason but sets no retry time. A chat that
	 * ends on a limit uses it: rerunning an idle chat at the reset is a product
	 * call nobody has made, so only helper and cron sessions are retried.
	 */
	async finishHelperSession(
		sessionId: string,
		outcome: { isError: boolean; text: string },
		options: { retry?: boolean } = {},
	): Promise<void> {
		const [session] = await this.db
			.select()
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)
		if (!session || session.status !== 'running') return

		// Same reason as the idle close: save the usage before the row goes final.
		await this.accumulateSessionUsage(session.id)

		// A helper that stopped on a Claude limit banner carries the reset time in
		// its result text. Read it the way the two exit paths do, so the retry
		// scheduler can rerun the helper once the allowance is back. Banners only:
		// this is the helper's final error text, not a whole stdout tail, so the
		// looser substring signals have nothing to add. A dead login or rejected API
		// key is named first: it has no reset time, so it is stored with its reason
		// but pickRetryAt returns null and nothing is retried or failed over.
		const limitReason = outcome.isError
			? (classifyClaudeAuthFailureText(outcome.text) ??
				classifyCreditExhaustion(outcome.text, { includeAmbiguousSignals: false }))
			: null
		const scheduledRetryAt = pickRetryAt(limitReason)

		const settled = await settleSession(
			session.id,
			outcome.isError
				? {
						kind: 'fail',
						classification: classifyExit({
							userStopped: false,
							status: 'failed',
							failureReason: limitReason,
						}),
						reason: outcome.text.slice(0, 300) || 'The helper ended its turn with an error',
						resultText: outcome.text,
						failureReason: limitReason ?? undefined,
						retryAt: options.retry === false ? undefined : (scheduledRetryAt ?? undefined),
						// Same settle source the idle close uses: the remote stop endpoint
						// validates it against a fixed list, and this is a close-out of an
						// idle interactive session.
						source: 'idle-watcher',
					}
				: {
						kind: 'complete',
						classification: 'agent_completed',
						source: 'idle-watcher',
						resultText: outcome.text,
					},
			this.buildSettleDeps(),
		)
		if (settled.alreadySettled) return

		if (outcome.isError && isClaudeAuthDeathText(outcome.text)) {
			reportClaudeSessionAuthDeath({
				sessionId: session.id,
				workspaceId: session.workspaceId,
				startedAt: session.startedAt,
				config: session.config as Record<string, unknown> | null,
			})
		}

		logger.info(`Helper session finished: ${session.id}`, { isError: outcome.isError })

		if (!session.agentServerId && session.containerId) {
			await this.containers.remove(session.containerId).catch((err) =>
				logger.warn('Failed to remove helper container', {
					sessionId: session.id,
					containerId: session.containerId,
					error: String(err),
				}),
			)
		}

		if (!(await this.hasOtherActiveSessions(session.actorId, session.id))) {
			const now = new Date()
			await this.db
				.update(actors)
				.set({ agentState: 'idle', agentStateUpdatedAt: now, updatedAt: now })
				.where(eq(actors.id, session.actorId))
				.catch((err) =>
					logger.warn('Failed to sync agentState after helper finished', {
						sessionId: session.id,
						error: String(err),
					}),
				)
		}

		this.telemetry.recordSessionEnded({
			sessionId: session.id,
			endReason: outcome.isError ? 'failed' : 'completed',
			durationMs: elapsedMs(session.startedAt, session.createdAt),
			agentServerUrl: LOCAL_RUNTIME_BUCKET,
			contextObjectId: session.initiatedFromObjectId,
		})

		// Prefix must stay 'Session completed' — the SSE /logs/stream endpoint
		// matches it to emit its `done` event (TERMINAL_SYSTEM_LOGS in routes/sessions.ts).
		await this.insertSystemLog(session.id, 'Session completed — result returned').catch((err) =>
			logger.warn('Failed to write helper close system log', {
				sessionId: session.id,
				error: String(err),
			}),
		)

		await this.clearActiveSession(session.id)
		await this.cleanupSession(session.id)

		await this.drainQueue(session.workspaceId).catch((err) =>
			logger.error('Failed to drain queue after helper finished', { error: String(err) }),
		)
	}

	/**
	 * One watchdog tick. Skips when the previous pass is still running: the
	 * passes work through rows serially, so an overlapping tick would re-select
	 * the same rows and process them twice.
	 */
	private async runWatchdog(): Promise<void> {
		if (
			this.watchdogStartedAt !== null &&
			Date.now() - this.watchdogStartedAt < SessionManager.WATCHDOG_STALE_MS
		) {
			logger.warn('Session watchdog: previous pass still running, skipping tick', {
				runningForMs: Date.now() - this.watchdogStartedAt,
			})
			return
		}
		// A pass older than WATCHDOG_STALE_MS stops blocking: an await that never
		// settles must not silence the reaper for good (known-pitfalls.md, "A
		// Re-Entrancy Flag With No Timeout"). That pass is left to finish detached.
		const startedAt = Date.now()
		this.watchdogStartedAt = startedAt
		try {
			await this.runWatchdogPass()
		} finally {
			// A stale pass that finishes late must not clear the flag of the pass that replaced it.
			if (this.watchdogStartedAt === startedAt) this.watchdogStartedAt = null
		}
	}

	private async runWatchdogPass(): Promise<void> {
		const now = new Date()
		// Reaper cutoff constants (§16.2). BOOT_STALL_MS is colocated with
		// _driveToRunning() in session-lifecycle.ts because that module is the
		// writer whose deadline it names; the rest are reaper-only.
		const WALL_TIMEOUT_MS = 2 * 60 * 60 * 1000
		const IDLE_PAUSE_MS = 10 * 60 * 1000
		const WAITING_BOUND_MS = 24 * 60 * 60 * 1000
		const QUEUED_RESCUE_MS = 2 * 60 * 1000
		const HEARTBEAT_STALE_MS = 60 * 1000
		const wallTimeoutCutoff = new Date(Date.now() - WALL_TIMEOUT_MS)
		const idlePauseCutoff = new Date(Date.now() - IDLE_PAUSE_MS)
		const waitingBoundCutoff = new Date(Date.now() - WAITING_BOUND_MS)
		const queuedRescueCutoff = new Date(Date.now() - QUEUED_RESCUE_MS)
		const heartbeatStaleCutoff = new Date(Date.now() - HEARTBEAT_STALE_MS)
		const bootStallCutoff = new Date(Date.now() - BOOT_STALL_MS)

		// Each step runs in its own try/catch so one throw does not skip the steps
		// after it, and its duration is logged once per pass.
		const passStartedAt = Date.now()
		const stepDurationsMs: Record<string, number> = {}
		let queuedForCapacity: number | null = null
		const runStep = async (name: string, step: () => Promise<void>): Promise<void> => {
			const stepStartedAt = Date.now()
			try {
				await step()
			} catch (err) {
				logger.error('Session watchdog step failed', { step: name, error: String(err) })
			}
			stepDurationsMs[name] = Date.now() - stepStartedAt
		}

		await runStep('heal-terminal', async () => {
			// 0. Heal rows that reached a terminal status but never had session_state
			// stamped done. Runs first so every step below sees them as finished.
			// Without it, steps 1, 7 and 9 select these rows by session_state alone
			// and redo them every pass, re-emitting runtime_session_ended each time.
			//
			// Bounded: at most TERMINAL_HEAL_BATCH rows per pass, and it stops for
			// good once a batch comes back short (settle now stamps done itself, so
			// nothing new should land here). The predicate has no index, so it must
			// not scan the table on every 60s tick.
			if (this.terminalHealDrained) return
			const batch = SessionManager.TERMINAL_HEAL_BATCH
			const healed = await this.db
				.update(sessions)
				.set({
					sessionState: 'done',
					stateEnteredAt: sql`coalesce(${sessions.completedAt}, now())`,
				})
				// Literal SQL, not drizzle columns: unqualified columns inside a subquery
				// bind to the wrong table (known-pitfalls.md).
				.where(
					sql`sessions.id IN (
						SELECT s.id FROM sessions s
						WHERE s.status IN (${sql.join(
							TERMINAL_STATUSES.map((status) => sql`${status}`),
							sql`, `,
						)}) AND s.session_state <> 'done'
						LIMIT ${batch}
					)`,
				)
				.returning({ id: sessions.id })
			if (healed.length < batch) this.terminalHealDrained = true
			if (healed.length > 0) {
				logger.warn('Session watchdog: healed terminal rows left with session_state not done', {
					count: healed.length,
				})
			}
		})

		await runStep('wall-timeout', async () => {
			// 1. Wall-timeout — reap running sessions past the 2h ceiling (§16.2).
			// Reads session_state, not the ambiguous status column, and folds in the
			// old "agent-server fallback" branch that only fired when timeoutAt was
			// null: state_entered_at is populated for every running session, so the
			// two branches collapse into one query.
			const timedOut = await this.db
				.select()
				.from(sessions)
				.where(
					and(
						eq(sessions.sessionState, 'running'),
						notInArray(sessions.status, [...TERMINAL_STATUSES]),
						or(
							lt(sessions.stateEnteredAt, wallTimeoutCutoff),
							and(isNotNull(sessions.timeoutAt), lt(sessions.timeoutAt, now)),
						),
					),
				)

			for (const session of timedOut) {
				// An interactive chat session reaching its timeout is the natural end
				// of an idle conversation, not a failure — the user simply stopped
				// writing. Give it the same graceful close-out as the idle-close
				// scanner below; the responder spawns a fresh session on the next
				// message. A session with an unanswered trailing message is excluded:
				// it died mid-turn, and only the `timeout` status lets the chat UI
				// surface that (see hasUnansweredConversationTurn).
				if (
					session.interactive &&
					session.conversationId !== null &&
					!(await this.hasUnansweredConversationTurn(session))
				) {
					logger.info(`Idle chat session reached timeout, completing: ${session.id}`)
					await this.completeIdleChatSession(session).catch((err) =>
						logger.error('Failed to complete idle chat session on timeout', {
							sessionId: session.id,
							error: String(err),
						}),
					)
					continue
				}
				logger.warn(`Session timed out: ${session.id}`)

				// A timeout that ran real work still spent real tokens — persist
				// whatever this segment accrued before the terminal row lands, so
				// the session record can be triaged. Without this the totalCostUsd
				// / inputTokens / outputTokens columns stay NULL forever and a
				// timeout that produced output is indistinguishable from one that
				// produced nothing. Additive so a prior pause's segment survives.
				// (Same fix PR #1722 landed on this line — kept here because it
				// reads the in-memory stdout tail that settleSession's own scope
				// can't see; settleSession's additive-overlay handles the delta
				// once accumulateSessionUsage has written it.)
				await this.accumulateSessionUsage(session.id)

				// settleSession is the only writer of terminal sessions.status. Its
				// stopSandbox / pushAgentFiles callbacks fold what used to be the
				// inline `containers.stop` and `agentStorage.pushAgentFiles` calls
				// (§3.1 fold-in for :3552 and :3683). Local container `.remove()`
				// runs after the settle so the container row does not linger —
				// settleSession's stopSandbox callback only stops, doesn't remove.
				const containerIdToRemove =
					!session.agentServerId && session.containerId ? session.containerId : null
				const settled = await settleSession(
					session.id,
					{
						kind: 'timeout',
						classification: 'wall_timeout',
						source: 'timeout-watchdog',
						reason: 'Session timed out',
						exitCode: 0,
					},
					this.buildSettleDeps(),
				)
				if (containerIdToRemove) {
					await this.containers.remove(containerIdToRemove).catch((err) =>
						logger.warn('Failed to remove timed-out container', {
							sessionId: session.id,
							containerId: containerIdToRemove,
							error: String(err),
						}),
					)
				}

				// Only sync the agent to idle if this was its last active session.
				if (!(await this.hasOtherActiveSessions(session.actorId, session.id))) {
					await this.db
						.update(actors)
						.set({ agentState: 'idle', agentStateUpdatedAt: now, updatedAt: now })
						.where(eq(actors.id, session.actorId))
						.catch((err) =>
							logger.warn('Failed to sync agentState after session timeout', {
								sessionId: session.id,
								error: String(err),
							}),
						)
				}

				// Only the pass that wins the terminal transition reports the end; a
				// row another writer already settled must not re-emit.
				if (!settled.alreadySettled) {
					this.telemetry.recordSessionEnded({
						sessionId: session.id,
						endReason: 'irrecoverable',
						durationMs: elapsedMs(session.startedAt, session.createdAt),
						agentServerUrl: LOCAL_RUNTIME_BUCKET,
						contextObjectId: session.initiatedFromObjectId,
					})
				}

				// Prefix must stay 'Session timed out' — the SSE /logs/stream endpoint
				// matches it to emit its `done` event (TERMINAL_SYSTEM_LOGS in
				// routes/sessions.ts).
				await this.insertSystemLog(session.id, 'Session timed out').catch((err) =>
					logger.warn('Failed to write timeout system log', {
						sessionId: session.id,
						error: String(err),
					}),
				)

				await this.clearActiveSession(session.id)
				await this.cleanupSession(session.id)

				// Start next queued session if capacity is available
				await this.drainQueue(session.workspaceId).catch((err) =>
					logger.error('Failed to drain queue after timeout', { error: String(err) }),
				)
			}
		})

		await runStep('idle-chat-close', async () => {
			// 2. Idle chat close — gracefully complete idle interactive conversation
			// sessions well before the 2h hard timeout. Idle is measured from the
			// last session_logs row; a user turn (persisted by writeInput) or any
			// agent output resets the clock. Reads session_state so it's disjoint
			// from any 'queued' / 'waiting_for_machine' row that happens to carry a
			// stale legacy status='running'. The prior agent-server-fallback reap
			// (kept its own 2h loop against `status='running' AND timeoutAt IS
			// NULL`) is intentionally gone — every terminal writer now stamps
			// session_state='done' via settleSession, and §16.2 collapses to five
			// sections; the primary wall-timeout above catches every stuck row.
			const chatIdleCutoff = new Date(Date.now() - this.chatIdleCloseMs)
			const idleChatCandidates = await this.db
				.select()
				.from(sessions)
				.where(
					and(
						eq(sessions.sessionState, 'running'),
						eq(sessions.interactive, true),
						isNotNull(sessions.conversationId),
						// Sessions younger than the idle window can't be idle-closed yet.
						lt(sessions.startedAt, chatIdleCutoff),
					),
				)
			for (const session of idleChatCandidates) {
				const [lastLog] = await this.db
					.select({ createdAt: sessionLogs.createdAt })
					.from(sessionLogs)
					.where(eq(sessionLogs.sessionId, session.id))
					.orderBy(desc(sessionLogs.createdAt))
					.limit(1)
				const lastActivity = lastLog?.createdAt ?? session.startedAt
				if (!lastActivity || lastActivity >= chatIdleCutoff) continue
				await this.completeIdleChatSession(session).catch((err) =>
					logger.error('Failed to complete idle chat session', {
						sessionId: session.id,
						error: String(err),
					}),
				)
			}
		})

		await runStep('idle-pause', async () => {
			// 3. Idle-pause — auto-pause idle non-interactive sessions with no log
			// output for >IDLE_PAUSE_MS. Interactive sessions (chat) are long-lived
			// by design and naturally idle between user turns; pausing them silently
			// breaks the next /input call.
			const runningSessions = await this.db
				.select()
				.from(sessions)
				.where(and(eq(sessions.sessionState, 'running'), eq(sessions.interactive, false)))

			for (const session of runningSessions) {
				const [lastLog] = await this.db
					.select()
					.from(sessionLogs)
					.where(eq(sessionLogs.sessionId, session.id))
					.orderBy(desc(sessionLogs.createdAt))
					.limit(1)

				const lastActivity = lastLog?.createdAt ?? session.startedAt
				if (!lastActivity || lastActivity >= idlePauseCutoff) continue

				// The "no logs in 10 min" heuristic gives a false positive whenever
				// dockerode's log stream drops mid-session — the session_logs table
				// stops growing even though the container is happily working. Before
				// pausing, confirm the container is actually gone *or* genuinely
				// idle; if it's still running, leave the reattach loop in
				// streamContainerLogs to recover and try again next tick.
				if (!session.containerId) {
					// A row still waiting for a workspace or agent-server slot has no
					// container yet, however long its last log line is. It is not
					// dead; the dispatcher stamps it running once it starts. How long
					// a row may wait is bounded by the waiting-bound step, not here.
					if (session.status !== 'running') continue

					// A `running` row with no containerId is unrecoverable — pauseSession
					// would reject on the same guard and the watchdog would log-spam
					// every minute forever. Route to terminal-failed instead.
					logger.warn('Marking session failed: running with no containerId', {
						sessionId: session.id,
					})
					await this.markSessionFailedAfterContainerLoss(
						session.id,
						session.workspaceId,
						NO_CONTAINER_ASSIGNED_MESSAGE,
					).catch((err) =>
						logger.error('Failed to mark session failed after container loss', {
							sessionId: session.id,
							error: String(err),
						}),
					)
					continue
				}

				if (!(await this.isContainerAlive(session.containerId))) {
					if (session.agentServerId) {
						// Agent-server session — containerId is an msb sandbox name on a
						// remote host; local Docker inspect is meaningless here. The
						// agent-server reports completion via its exit callback.
						continue
					}
					// Local Docker session — container is gone. watchContainerExit is not
					// re-registered after a server restart, so it will never fire for
					// these sessions. Mark as failed to free workspace capacity.
					logger.warn('Marking session failed: local container no longer running', {
						sessionId: session.id,
					})
					await this.markSessionFailedAfterContainerLoss(session.id, session.workspaceId).catch(
						(err) =>
							logger.error('Failed to mark session failed after container loss', {
								sessionId: session.id,
								error: String(err),
							}),
					)
					continue
				}

				logger.info(`Auto-pausing idle session: ${session.id}`)
				this.pauseSession(session.id)
					.then(async () => {
						// Only reflect paused at the agent level if no other session is active.
						if (await this.hasOtherActiveSessions(session.actorId, session.id)) return
						await this.db
							.update(actors)
							.set({
								agentState: 'paused',
								agentStateUpdatedAt: new Date(),
								// An idle auto-pause is not a person's pause: it must keep waking on chat.
								metadata: withoutHumanPauseMarker,
								updatedAt: new Date(),
							})
							// Not if a person paused it meanwhile: this write would drop their marker.
							.where(and(eq(actors.id, session.actorId), notHumanPaused))
							.catch((err) =>
								logger.warn('Failed to sync agentState after auto-pause', {
									sessionId: session.id,
									error: String(err),
								}),
							)
					})
					.catch((err) =>
						logger.error('Auto-pause failed', { sessionId: session.id, error: String(err) }),
					)
			}
		})

		await runStep('budget-check', async () => {
			// 4. Mid-session budget check for maskin_plan sessions — including
			// interactive ones exempt from the idle auto-pause above, which can run
			// for the full 2h timeout otherwise unchecked. See
			// enforceRunningSessionBudget for the full rationale.
			const maskinPlanRunning = await this.db
				.select()
				.from(sessions)
				.where(
					and(
						eq(sessions.sessionState, 'running'),
						sql`${sessions.config}->>'llm_route' = ${LLM_ROUTE_MASKIN_PLAN}`,
					),
				)
			for (const session of maskinPlanRunning) {
				await this.enforceRunningSessionBudget(session).catch((err) =>
					logger.error('Failed to enforce running-session budget', {
						sessionId: session.id,
						error: String(err),
					}),
				)
			}
		})

		await runStep('archive-paused', async () => {
			// 5. Archive old paused sessions (7 days). Reads sessions.status because
			// 'paused' isn't a session_state value (paused sessions are session_state
			// = 'done' with a paused terminal status); this is a terminal
			// housekeeping sweep, not an at-risk cutoff.
			const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
			const expiredPaused = await this.db
				.select()
				.from(sessions)
				.where(and(eq(sessions.status, 'paused'), lt(sessions.updatedAt, sevenDaysAgo)))

			for (const session of expiredPaused) {
				if (session.snapshotPath) {
					await this.storage.delete(session.snapshotPath).catch((err) =>
						logger.warn('Failed to delete snapshot', {
							sessionId: session.id,
							snapshotPath: session.snapshotPath,
							error: String(err),
						}),
					)
				}
				// settleSession is the only writer of terminal sessions.status. The
				// row is already 'paused' — settleSession's `wasAlreadyTerminal`
				// gate (only 4 truly-terminal statuses) lets a paused row flip
				// here. No stopSandbox / pushAgentFiles: the container was gone
				// at pause time and /agent lives in the snapshot we just deleted.
				await settleSession(
					session.id,
					{
						kind: 'complete',
						classification: 'agent_completed',
						source: 'reaper',
						reason: 'Paused session archived after retention window',
						exitCode: 0,
					},
					this.buildSettleDeps({ skipStop: true, skipPush: true }),
				)
				// settleSession doesn't touch snapshotPath on kind='complete', so
				// clear it explicitly to match the previous archival semantics —
				// the S3 object is already gone by the delete() above.
				await this.db
					.update(sessions)
					.set({ snapshotPath: null, updatedAt: now })
					.where(eq(sessions.id, session.id))

				await this.clearActiveSession(session.id)
				logger.info(`Archived expired paused session: ${session.id}`)
			}
		})

		await runStep('prune-logs', async () => {
			// 6. Prune old session logs
			await this.pruneSessionLogs()
		})

		await runStep('heal-running', async () => {
			// 6b. Heal rows already running at the status level whose session_state
			// never advanced (rows dispatched before the writers set both, or a
			// lost write). Without this, queued-rescue below re-fires the driver on
			// a live session, startSession() throws on its running status, the row
			// is left in 'starting', and boot-stall (9) fails it as startup_stalled
			// while it is still working.
			await this.db
				.update(sessions)
				.set({
					sessionState: 'running',
					stateEnteredAt: sql`coalesce(${sessions.startedAt}, now())`,
				})
				.where(
					and(
						eq(sessions.status, 'running'),
						inArray(sessions.sessionState, ['queued', 'starting']),
					),
				)
		})

		await runStep('queued-rescue', async () => {
			// 7. Queued-rescue — re-fire _driveToRunning() on rows whose previous
			// driver died mid-drive. A row still in session_state='queued' past 2min
			// with a stale (or absent) driver_heartbeat_at is one nobody is actively
			// driving anymore. Re-fire is safe because _driveToRunning enters
			// 'starting' before dispatch, so a healthy in-flight drive keeps its
			// heartbeat fresh and never matches this cutoff.
			const queuedRescueCandidates = await this.db
				.select()
				.from(sessions)
				.where(
					and(
						// A row at status 'queued' is waiting for a workspace slot and has not
						// begun to launch, whichever session_state it carries. _driveToRunning
						// writes 'starting' before the capacity check, so a driver that died
						// in between (restart, deploy, a hang) leaves exactly that pair behind.
						or(
							eq(sessions.sessionState, 'queued'),
							and(eq(sessions.sessionState, 'starting'), eq(sessions.status, 'queued')),
						),
						notInArray(sessions.status, [...TERMINAL_STATUSES]),
						lt(sessions.stateEnteredAt, queuedRescueCutoff),
						or(
							isNull(sessions.driverHeartbeatAt),
							lt(sessions.driverHeartbeatAt, heartbeatStaleCutoff),
						),
					),
				)
			for (const session of queuedRescueCandidates) {
				logger.warn(`Queued rescue: re-firing driver for session ${session.id}`, {
					workspaceId: session.workspaceId,
					stateEnteredAt: session.stateEnteredAt,
					driverHeartbeatAt: session.driverHeartbeatAt,
				})
				// Fire and forget — the driver either transitions to 'starting'
				// (boot-stall now owns the row's timeline) or fails and the row stays
				// eligible for another rescue on the next tick.
				void _driveToRunning(session.id).catch((err) =>
					logger.error('Queued rescue: _driveToRunning failed', {
						sessionId: session.id,
						error: String(err),
					}),
				)
			}
		})

		await runStep('waiting-bound', async () => {
			// 8. Waiting-bound — rows sitting in session_state='waiting_for_machine'
			// for >24h are stuck behind a permanent capacity shortfall. Every stuck
			// state emits a PostHog signal once, with a reason, so on-call sees the
			// accumulation. A row is also settled as failed (dispatch_failure) when
			// nothing can still start it: it is not held at the daily limit and has
			// no pending dispatch-queue row. Held rows and rows with a live queue
			// row (due, leased or backing off) are waiting for real and stay.
			const waitingStuck = await this.db
				.select()
				.from(sessions)
				.where(
					and(
						eq(sessions.sessionState, 'waiting_for_machine'),
						lt(sessions.stateEnteredAt, waitingBoundCutoff),
					),
				)
			for (const session of waitingStuck) {
				// Once per stuck state. The state is named by state_entered_at: the reaper
				// remembers the one it reported in config.waiting_stuck_emitted_for, so the
				// next pass over the same state stays quiet and a new state reports again.
				// The write is the claim, so two replicas cannot both report it.
				const stateKey = session.stateEnteredAt?.toISOString() ?? 'unknown'
				const [claimed] = await this.db
					.update(sessions)
					.set({
						config: sql`coalesce(${sessions.config}, '{}'::jsonb) || ${JSON.stringify({ waiting_stuck_emitted_for: stateKey })}::jsonb`,
					})
					.where(
						and(
							eq(sessions.id, session.id),
							eq(sessions.sessionState, 'waiting_for_machine'),
							sql`${sessions.config}->>'waiting_stuck_emitted_for' is distinct from ${stateKey}`,
						),
					)
					.returning({ id: sessions.id })
				// The settle check below runs whether or not this pass reported the state,
				// so a row that was reported on an earlier pass is still settled.
				if (claimed) {
					// Why it waits: held at the daily limit, a queue row that has not run yet, or no
					// queue row at all (nothing will ever start it).
					const [queueRow] = await this.db
						.select({
							attempt: sessionDispatchAttempts.attempt,
							maxAttempts: sessionDispatchAttempts.maxAttempts,
							status: sessionDispatchAttempts.status,
							nextAttemptAt: sessionDispatchAttempts.nextAttemptAt,
						})
						.from(sessionDispatchAttempts)
						.where(eq(sessionDispatchAttempts.sessionId, session.id))
						.limit(1)
					const held = (session.config as { held?: { released_at?: string } } | null)?.held
					const reason =
						held && !held.released_at
							? 'held_at_daily_limit'
							: queueRow
								? 'queue_row_exists'
								: 'no_queue_row'
					const waitedHours = session.stateEnteredAt
						? Math.round((Date.now() - session.stateEnteredAt.getTime()) / (60 * 60 * 1000))
						: null

					logger.warn(`Session waiting for machine >24h: ${session.id}`, {
						workspaceId: session.workspaceId,
						stateEnteredAt: session.stateEnteredAt,
						reason,
					})
					await capturePosthogEvent('session_waiting_stuck', session.id, {
						workspace_id: session.workspaceId,
						actor_id: session.actorId,
						state_entered_at: session.stateEnteredAt?.toISOString() ?? null,
						waited_hours: waitedHours,
						reason,
						...(queueRow
							? {
									queue_attempts: queueRow.attempt,
									queue_max_attempts: queueRow.maxAttempts,
									queue_status: queueRow.status,
									queue_next_attempt_at: queueRow.nextAttemptAt.toISOString(),
								}
							: {}),
					}).catch((err) =>
						logger.warn('Failed to emit session_waiting_stuck PostHog event', {
							sessionId: session.id,
							error: String(err),
						}),
					)
				}

				// Re-read with the full condition so a row that moved on, was held or got a
				// queue row since the select above is left alone.
				const [orphan] = await this.db
					.select({ id: sessions.id })
					.from(sessions)
					.where(
						and(
							eq(sessions.id, session.id),
							eq(sessions.sessionState, 'waiting_for_machine'),
							lt(sessions.stateEnteredAt, waitingBoundCutoff),
							notInArray(sessions.status, [...TERMINAL_STATUSES, 'running']),
							sql`NOT ${heldNotReleased}`,
							sql`NOT EXISTS (
								SELECT 1 FROM ${sessionDispatchAttempts}
								WHERE ${sessionDispatchAttempts.sessionId} = ${sessions.id}
									AND ${sessionDispatchAttempts.status} = 'pending'
							)`,
						),
					)
					.limit(1)
				if (!orphan) continue

				const waitedHours = session.stateEnteredAt
					? Math.round((Date.now() - session.stateEnteredAt.getTime()) / (60 * 60 * 1000))
					: null
				const waitingFailureReason: SessionResultFailureReason = {
					provider: 'maskin',
					reason_code: 'dispatch_failed',
					human_message:
						'This session never started — it waited more than 24 hours for a machine and nothing was queued to start it. It was closed out automatically. Nothing was executed. Start a new session to try again.',
					http_status: null,
					reset_at: null,
					verbatim_output: `Sat in waiting_for_machine for ${waitedHours ?? 'over 24'}h with no pending dispatch-queue row and no daily-limit hold.`,
				}
				logger.warn(`Failing session stuck waiting for a machine: ${session.id}`, {
					workspaceId: session.workspaceId,
					waitedHours,
				})
				// The stop is not skipped: the dispatcher may have reached an agent server
				// before the state stopped moving. It is by session id and idempotent.
				const settled = await settleSession(
					session.id,
					{
						kind: 'fail',
						classification: 'dispatch_failure',
						source: 'reaper',
						reason: 'Session stuck waiting for a machine with no queued dispatch',
						exitCode: 0,
						failureReason: waitingFailureReason,
					},
					this.buildSettleDeps({ skipPush: true }),
				)
				await this.insertSystemLog(session.id, waitingFailureReason.human_message).catch((err) =>
					logger.warn('Failed to append waiting-stuck log line', {
						sessionId: session.id,
						error: String(err),
					}),
				)
				if (!settled.alreadySettled) {
					this.telemetry.recordSessionEnded({
						sessionId: session.id,
						endReason: 'failed',
						durationMs: elapsedMs(session.startedAt, session.createdAt),
						agentServerUrl: LOCAL_RUNTIME_BUCKET,
						contextObjectId: session.initiatedFromObjectId,
					})
				}
				await this.clearActiveSession(session.id)
				await this.cleanupSession(session.id)
			}
		})

		await runStep('boot-stall', async () => {
			// 9. Boot-stall — rows sitting in session_state='starting' past
			// BOOT_STALL_MS (5 min) whose driver never reached 'running'. Replaces
			// the old zombie-starting sweep at 10 min; the tighter budget catches
			// stalls before they occupy workspace capacity for a full extra
			// dispatcher-retry window.
			const stuckStarting = await this.db
				.select()
				.from(sessions)
				.where(
					and(
						eq(sessions.sessionState, 'starting'),
						// Excludes running as well as the terminal statuses: a row that
						// turned running after the heal above is live, never stopped.
						// Also excludes 'queued': that row is waiting for a workspace slot
						// and never began to launch, so it has not stalled. Queued-rescue
						// above re-drives it. A real launch stall has status 'starting'.
						notInArray(sessions.status, [...TERMINAL_STATUSES, 'running', 'queued']),
						lt(sessions.stateEnteredAt, bootStallCutoff),
					),
				)

			for (const session of stuckStarting) {
				// Everything this pass knows about WHY the launch stalled is on the
				// row itself: whether a route was ever resolved (`config.llm_route`
				// is absent when resolution never returned), whether a container or
				// sandbox was ever created, and how long it sat. Recording that as a
				// structured `failure_reason` is the difference between a session an
				// agent can triage from `get_session` and the bare "stuck in starting
				// state" that sent the last incident chasing the container pool.
				const stalledConfig = (session.config as Record<string, unknown>) ?? {}
				const stalledRoute = stalledConfig.llm_route
				const stalledSince = session.stateEnteredAt ?? session.updatedAt ?? session.createdAt
				const stalledForMs = stalledSince ? Date.now() - stalledSince.getTime() : 0
				const reachedRuntime = Boolean(session.containerId || session.agentServerId)
				const diagnosis = reachedRuntime
					? `Launch stalled after the runtime was assigned (container=${session.containerId ?? 'none'}, agent_server=${session.agentServerId ?? 'none'}).`
					: typeof stalledRoute === 'string'
						? `Launch stalled after resolving the ${stalledRoute} LLM route but before any container or sandbox was created.`
						: 'Launch stalled before an LLM route was resolved — no container or sandbox was ever created. Most often a credential lookup that never returned.'
				const verbatim = `${diagnosis} Sat in 'starting' for ${Math.round(stalledForMs / 1000)}s before the cleanup pass closed it out.`

				logger.warn(`Failing boot-stalled session: ${session.id}`, {
					workspaceId: session.workspaceId,
					llmRoute: stalledRoute ?? null,
					reachedRuntime,
					stalledForMs,
				})

				const stalledFailureReason: SessionResultFailureReason = {
					provider: 'maskin',
					reason_code: 'startup_stalled',
					human_message:
						'This session never started — the launch stalled before anything ran, and it was closed out automatically. Nothing was executed. Start a new session to try again.',
					http_status: null,
					reset_at: null,
					verbatim_output: verbatim,
				}

				// settleSession is the only writer of terminal sessions.status.
				// classification='startup_stalled' — settleSession's push guard
				// already skips pushAgentFiles for this classification (nothing
				// was ever written to /agent). The stop is NOT skipped: the slot
				// claim sets agent_server_id before any sandbox exists, and
				// container_id is only written after startSession returns, so a
				// sandbox can be live while the row has no container_id. The stop
				// is by session id and idempotent (sandbox-not-found maps to
				// skipped-none-live), so a stall that never made a sandbox is a
				// no-op. Live rows never get here: step 6b heals status='running'
				// rows first and the select above excludes them.
				// A stall with no container and no agent server ran nothing, so one more
				// try later is safe. Only the first attempt qualifies: the scheduler's rerun
				// carries attempt_number 2, so a rerun that stalls again is not queued again.
				const stalledRetryAt =
					!reachedRuntime && session.attemptNumber === 1
						? new Date(Date.now() + DISPATCH_REQUEUE_DELAY_MS)
						: null
				const settled = await settleSession(
					session.id,
					{
						kind: 'fail',
						classification: 'startup_stalled',
						source: 'reaper',
						reason: 'Session stuck in starting state',
						exitCode: 0,
						failureReason: stalledFailureReason,
						...(stalledRetryAt ? { retryAt: stalledRetryAt } : {}),
					},
					this.buildSettleDeps({ skipPush: true }),
				)

				await this.insertSystemLog(session.id, stalledFailureReason.human_message).catch((err) =>
					logger.warn('Failed to append stalled-launch log line', {
						sessionId: session.id,
						error: String(err),
					}),
				)

				// Same rule as the timeout step: emit only when this pass settled the row.
				if (!settled.alreadySettled) {
					this.telemetry.recordSessionEnded({
						sessionId: session.id,
						endReason: 'failed',
						durationMs: elapsedMs(session.startedAt, session.createdAt),
						agentServerUrl: LOCAL_RUNTIME_BUCKET,
						contextObjectId: session.initiatedFromObjectId,
					})
				}

				await this.clearActiveSession(session.id)
				await this.cleanupSession(session.id)

				// Free capacity for the workspace so queued sessions can start
				await this.drainQueue(session.workspaceId).catch((err) =>
					logger.error('Failed to drain queue after boot-stall cleanup', { error: String(err) }),
				)
			}
		})

		await runStep('drain-queue', async () => {
			// 10. Drain queued sessions for workspaces that have capacity. Still
			// reads sessions.status here because drainQueue itself is a legacy
			// queue-mechanics pass, not an at-risk cutoff — it needs to catch pre-
			// and post-Commit-5 rows equivalently (session_state defaults to
			// 'queued' on new rows regardless of status).
			const queuedSessions = await this.db
				.select({ workspaceId: sessions.workspaceId })
				.from(sessions)
				.where(or(eq(sessions.status, 'queued'), eq(sessions.status, 'pending')))
				.groupBy(sessions.workspaceId)

			for (const { workspaceId } of queuedSessions) {
				await this.drainQueue(workspaceId).catch((err) =>
					logger.error('Failed to drain queue in watchdog', { workspaceId, error: String(err) }),
				)
			}
		})

		await runStep('queue-depth', async () => {
			// 11. Queue depth — sessions waiting for a slot, either a workspace
			// session budget (status='queued') or an agent-server machine
			// (session_state='waiting_for_machine'). A non-zero count means work is
			// stuck behind full slots; alert on this line. Read-only.
			const queued = await this.getQueuedForCapacity()
			queuedForCapacity = queued.count
			if (queued.count > 0) {
				logger.warn('Sessions queued for capacity', {
					queuedForCapacity: queued.count,
					oldestWaitSeconds:
						queued.oldestWaitMs === null ? null : Math.round(queued.oldestWaitMs / 1000),
				})
			}
		})

		logger.info('Session watchdog pass complete', {
			totalMs: Date.now() - passStartedAt,
			queuedForCapacity,
			stepDurationsMs,
		})
	}

	/**
	 * How many live sessions are waiting for a slot, and how long the oldest has
	 * waited. Counts both queues: the per-workspace session budget
	 * (status='queued') and the agent-server's machine slots
	 * (session_state='waiting_for_machine'). Terminal rows never count.
	 */
	async getQueuedForCapacity(): Promise<{ count: number; oldestWaitMs: number | null }> {
		const [row] = await this.db
			.select({
				count: countFn(),
				oldest: sql<
					Date | string | null
				>`min(coalesce(${sessions.stateEnteredAt}, ${sessions.createdAt}))`,
			})
			.from(sessions)
			.where(
				and(
					notInArray(sessions.status, [...TERMINAL_STATUSES]),
					or(eq(sessions.status, 'queued'), eq(sessions.sessionState, 'waiting_for_machine')),
					// Held at the daily limit on purpose, not stuck behind a full slot.
					sql`NOT ${heldNotReleased}`,
				),
			)
		const count = Number(row?.count ?? 0)
		const oldest = row?.oldest ? new Date(row.oldest) : null
		return { count, oldestWaitMs: oldest ? Math.max(0, Date.now() - oldest.getTime()) : null }
	}

	private async reportSkillPullFailures(
		sessionId: string,
		result: PullWorkspaceSkillsResult,
	): Promise<void> {
		if (result.failures.length === 0) return
		const names = result.failures.map((f) => f.name).join(', ')
		await this.insertSystemLog(
			sessionId,
			`Warning: ${result.failures.length} workspace skill(s) could not be pulled and are unavailable in this session: ${names}`,
		)
	}

	/**
	 * Append a `system`-stream line to a session's log and push it out over SSE.
	 *
	 * Public because the session lifecycle has failure paths that live outside
	 * this class — the dispatch queue giving up, the reconciler finding a lost
	 * sandbox, an agent being deleted mid-run — and each one is invisible to the
	 * user unless it says so in the transcript they're actually watching. A
	 * `result.failure_reason` alone only renders once the session detail panel is
	 * open; the log line is what appears in the live stream.
	 */
	/**
	 * Ingest the outcome of host-side skill staging reported by apps/agent-
	 * server over `POST /api/internal/agent-servers/sessions/:id/skill-staging`.
	 * Stores the counts on `sessions.config` so downstream events (the terminal
	 * `agent_session_completed` emit below, the system log, any future debug
	 * inspection) see a single ground truth for what actually landed in
	 * `/agent/skills/`, and fires `session_skill_load_failed` when the manifest
	 * reported any per-skill errors (the loud G1 signal from tech spec §7).
	 *
	 * Never throws: analytics failure and a DB-write blip must not fail the
	 * inbound HTTP call (the sandbox is already up and running by the time
	 * this fires; a failed record has no useful retry on the caller side).
	 */
	async recordSkillStagingResult(
		sessionId: string,
		result: {
			manifestSkills: number
			staged: number
			failures: { name: string; error: string }[]
		},
	): Promise<void> {
		let session: typeof sessions.$inferSelect | undefined
		try {
			const rows = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
			session = rows[0]
		} catch (err) {
			logger.error('Failed to load session for skill-staging record', {
				sessionId,
				error: String(err),
			})
			return
		}
		if (!session) {
			logger.warn('Skill-staging report for unknown session — dropping', { sessionId })
			return
		}

		const [agent] = await this.db
			.select({ id: actors.id })
			.from(actors)
			.where(eq(actors.id, session.actorId))
			.limit(1)

		const priorConfig = (session.config as Record<string, unknown>) ?? {}
		const nextConfig = {
			...priorConfig,
			skill_staging: {
				manifest_skills: result.manifestSkills,
				staged: result.staged,
				failure_count: result.failures.length,
				failure_names: result.failures.slice(0, 20).map((f) => f.name),
			},
		}
		try {
			await this.db
				.update(sessions)
				.set({ config: nextConfig as typeof sessions.$inferInsert.config, updatedAt: new Date() })
				.where(eq(sessions.id, sessionId))
		} catch (err) {
			logger.warn('Failed to persist skill-staging outcome onto session config', {
				sessionId,
				error: String(err),
			})
		}

		logger.info('Recorded session skill-staging outcome', {
			sessionId,
			manifestSkills: result.manifestSkills,
			staged: result.staged,
			failureCount: result.failures.length,
		})

		if (result.failures.length > 0 && agent) {
			void trackSessionSkillLoadFailed({
				workspaceId: session.workspaceId,
				sessionId,
				agentId: agent.id,
				failureCount: result.failures.length,
				failureNames: result.failures.slice(0, 20).map((f) => f.name),
			})
			// Surface into the session's own transcript so an operator diagnosing
			// a live "Unknown skill" report sees the staging failure inline
			// rather than having to correlate to PostHog. Prefix stays terse —
			// this fires inside the session's log stream.
			try {
				await this.insertSystemLog(
					sessionId,
					`Skill staging: ${result.staged}/${result.manifestSkills} skills landed, ${result.failures.length} failed (${result.failures
						.slice(0, 5)
						.map((f) => f.name)
						.join(', ')})`,
				)
			} catch (err) {
				logger.warn('Failed to insert skill-staging system log line', {
					sessionId,
					error: String(err),
				})
			}
		}
	}

	/**
	 * Fire the dev-side `agent_session_completed` PostHog event carrying the
	 * G1 skill-provisioning counts recorded at start + updated on staging.
	 * Reads directly from `session.config.skill_staging` so a session that
	 * predates this bet (no `skill_staging` written) emits `undefined`
	 * for both counts, which PostHog surfaces as "property absent" — the
	 * correct semantics for "we don't know".
	 *
	 * Best-effort — a PostHog outage must not block the terminal path that
	 * SSE clients + downstream watchdogs depend on.
	 */
	private async emitCompletedWithSkills(
		session: typeof sessions.$inferSelect,
		outcome: 'completed' | 'failed' | 'timeout',
	): Promise<void> {
		try {
			const config = (session.config as Record<string, unknown>) ?? {}
			const staging = config.skill_staging as
				| { manifest_skills?: number; staged?: number }
				| undefined
			const skillsAttached =
				typeof staging?.manifest_skills === 'number' ? staging.manifest_skills : undefined
			const skillsStaged = typeof staging?.staged === 'number' ? staging.staged : undefined
			// The row may predate settle (no completedAt yet), so fall back to now.
			const startedAt = session.startedAt ?? session.createdAt
			const durationMs = startedAt
				? Math.max(0, (session.completedAt ?? new Date()).getTime() - startedAt.getTime())
				: undefined
			// Unknown stays unknown: a failed lookup leaves the property off, it never reads as false.
			const madeChange = await sessionMadeChange(this.db, session).catch((err) => {
				logger.warn('Failed to work out made_change for agent_session_completed', {
					sessionId: session.id,
					error: String(err),
				})
				return undefined
			})
			await trackAgentSessionCompletedWithSkills({
				workspaceId: session.workspaceId,
				sessionId: session.id,
				agentId: session.actorId,
				outcome,
				madeChange,
				skillsAttached,
				skillsStaged,
				modelProps: {
					model: session.modelName ?? null,
					modelSource: typeof config.llm_model_source === 'string' ? config.llm_model_source : null,
					route: typeof config.llm_route === 'string' ? config.llm_route : null,
				},
				durationMs,
			})
		} catch (err) {
			// Never propagate — completion path must not be blocked by analytics.
			logger.warn('Failed to emit dev-side agent_session_completed', {
				sessionId: session.id,
				error: String(err),
			})
		}
	}

	async insertSystemLog(sessionId: string, content: string): Promise<void> {
		const [log] = await this.db
			.insert(sessionLogs)
			.values({ sessionId, stream: 'system', content })
			.returning()

		if (log) {
			this.emit('log', {
				sessionId,
				logId: log.id,
				stream: 'system',
				data: content,
			} satisfies SessionLogEvent)
		}
	}

	private prepareAgentBaseImage(): Promise<void> {
		if (!this.agentBaseBuildContext) return Promise.resolve()
		if (!this.agentBaseImageReady) {
			this.agentBaseImageReady = this.containers
				.ensureImage('agent-base:latest', this.agentBaseBuildContext)
				.catch((err) => {
					this.agentBaseImageReady = null
					throw err
				})
		}
		return this.agentBaseImageReady
	}

	private async cleanupSession(sessionId: string): Promise<void> {
		const sessionData = this.activeSessions.get(sessionId)
		if (sessionData) {
			await rm(sessionData.tempDir, { recursive: true, force: true }).catch((err) =>
				logger.warn('Failed to clean up temp dir', {
					sessionId,
					tempDir: sessionData.tempDir,
					error: String(err),
				}),
			)
			this.activeSessions.delete(sessionId)
		}
		// Always drop classifier state — safe if never registered, and covers
		// paths (queue-drain rejection, remote sessions) that have no
		// activeSessions entry to key off.
		sessionGithubLogClassifier.unregisterSession(sessionId)
		thinkingRowThrottle.forget(sessionId)
		sessionLogRedactor.forget(sessionId)
	}

	/**
	 * Append log lines received from a remote agent-server and emit them on the
	 * in-process bus so SSE /logs/stream clients see them in real time.
	 *
	 * `stdout` lines are also passed through the github tool-call classifier —
	 * a failed `tool_result` for a `mcp__github-*` tool triggers an extra
	 * `system`-stream log line carrying `cause_tag=<tag>` so a grep of
	 * `session_logs` for the last 100 failures finds every tagged failure.
	 */
	async appendRemoteSessionLogs(
		sessionId: string,
		lines: Array<{ stream: 'stdout' | 'stderr' | 'system'; content: string }>,
	): Promise<void> {
		for (const rawLine of lines) {
			const line = { ...rawLine, content: sessionLogRedactor.redact(sessionId, rawLine.content) }
			if (line.stream === 'stdout' && thinkingRowThrottle.shouldDrop(sessionId, line.content)) {
				continue
			}
			if (line.stream === 'stdout') {
				await this.emitGithubCauseTagIfAny(sessionId, line.content)
				await this.emitUnhealthyMcpWarningIfAny(sessionId, line.content)
			}
			const [log] = await this.db
				.insert(sessionLogs)
				.values({ sessionId, stream: line.stream, content: line.content })
				.returning()
			if (log) {
				this.emit('log', {
					sessionId,
					logId: log.id,
					stream: line.stream,
					data: line.content,
				} satisfies SessionLogEvent)
				if (line.stream === 'stdout') {
					await this.turnFinalizer.onStdout(sessionId, line.content, log.id)
					await this.recordTurnUsage(sessionId, line.content)
					this.observeFirstCallSize(sessionId, line.content)
					await this.observeTurnSize(sessionId, line.content)
				}
			}
		}
	}

	/**
	 * Run one chunk of stdout through the github tool-call log classifier.
	 * Chunks may contain multiple newline-delimited stream-json envelopes; each
	 * one is classified independently. Emits at most one `system`-stream log
	 * line per failed github tool_result, carrying the parent bet AC-6
	 * cause_tag and (when present) the installation_id + mint_age_seconds.
	 * Errors are swallowed — a classifier hiccup must not drop the original
	 * log write.
	 */
	private async emitGithubCauseTagIfAny(sessionId: string, chunk: string): Promise<void> {
		if (chunk.length === 0) return
		const lines = chunk.split('\n')
		for (const line of lines) {
			if (line.length === 0) continue
			try {
				const result = await sessionGithubLogClassifier.classifyLine(sessionId, line)
				if (result) {
					await this.insertSystemLog(sessionId, result.taggedLine)
				}
			} catch (err) {
				logger.warn('github log classifier failed for a line', {
					sessionId,
					error: err instanceof Error ? err.message : String(err),
				})
			}
		}
	}

	/**
	 * Surface MCP servers that are not up, from the runtime's own `init`
	 * envelope. A server stuck at "failed" contributes no tools, and nothing
	 * else in the pipeline notices — the agent simply finds the capability
	 * missing and tells the user it was never wired, while the service behind it
	 * looks healthy everywhere else. Emitting a `system` log makes it visible
	 * to both the user and the agent.
	 *
	 * A server that is only "pending" at init is not a failure: it is reported
	 * as still starting, then re-sampled event by event on this same stream
	 * (MCP tool use proves it is up) until it settles or the cap timer fires.
	 * Corrections are a second log line; system logs are append-only. Errors are
	 * swallowed: a health-check hiccup must not drop the original log write.
	 */
	private async emitUnhealthyMcpWarningIfAny(sessionId: string, chunk: string): Promise<void> {
		if (chunk.length === 0) return

		const existing = this.mcpHealth.get(sessionId)
		if (existing?.resolved) return
		// Checked before any parse work so a chunk after the cap cannot re-open it.
		if (existing && Date.now() >= existing.capAt) {
			await this.expireMcpHealth(sessionId, existing)
			return
		}

		let lines: string[]
		try {
			const carried = this.mcpHealthBuffers.get(sessionId) ?? ''
			const split = splitLines(carried + chunk)
			lines = split.lines
			const { remainder } = split
			if (remainder.length > MAX_BUFFERED_MCP_HEALTH_BYTES) {
				// A stream that never emits a newline must not eat memory.
				this.mcpHealthBuffers.delete(sessionId)
			} else if (remainder) {
				this.mcpHealthBuffers.set(sessionId, remainder)
			} else {
				this.mcpHealthBuffers.delete(sessionId)
			}
		} catch (err) {
			logger.warn('mcp health line buffering failed', {
				sessionId,
				error: err instanceof Error ? err.message : String(err),
			})
			return
		}

		for (const line of lines) {
			if (line.length === 0) continue
			try {
				await this.processMcpHealthLine(sessionId, line)
			} catch (err) {
				logger.warn('mcp health check failed for a line', {
					sessionId,
					error: err instanceof Error ? err.message : String(err),
				})
			}
		}
	}

	private async processMcpHealthLine(sessionId: string, line: string): Promise<void> {
		let entry = this.mcpHealth.get(sessionId)
		if (entry?.resolved) return

		const init = parseMcpInit(line)
		const expected = this.mcpExpected.get(sessionId)
		let messages: string[]
		let outcomes: McpServerOutcome[] = []
		if (init && !entry) {
			const servers: McpServerHealthMap = new Map()
			messages = registerMcpInit(servers, init, expected?.names)
			if (expected) {
				outcomes = initOutcomes(servers, init, expected.integrationByServer.keys())
			}
			if (servers.size === 0) {
				await this.recordIntegrationMcpOutcomes(sessionId, outcomes)
				return
			}
			entry = { servers, capAt: Date.now() + MCP_HEALTH_RESAMPLE_CAP_MS, resolved: false }
			this.mcpHealth.set(sessionId, entry)
			logger.warn('MCP servers not connected at init', { sessionId, count: servers.size })
			if (hasPendingMcpServers(servers)) {
				const armed = entry
				armed.timer = setTimeout(() => {
					void this.expireMcpHealth(sessionId, armed)
				}, MCP_HEALTH_RESAMPLE_CAP_MS)
				armed.timer.unref()
			}
		} else if (!entry) {
			return
		} else {
			const before = new Map<string, McpReportState>(
				[...entry.servers].map(([name, health]) => [name, health.state]),
			)
			messages = init ? applyMcpEnvelope(entry.servers, init) : applyMcpToolUse(entry.servers, line)
			if (expected) {
				outcomes = changedOutcomes(entry.servers, before, expected.integrationByServer.keys())
			}
		}

		// Settle before awaiting any emit, so a concurrent chunk or the cap timer
		// cannot double-emit.
		if (!hasPendingMcpServers(entry.servers)) {
			entry.resolved = true
			clearTimeout(entry.timer)
		}
		for (const message of messages) await this.insertSystemLog(sessionId, message)
		await this.recordIntegrationMcpOutcomes(sessionId, outcomes)
	}

	/**
	 * Keep the latest result for each server that belongs to a workspace
	 * integration, so the integration page can show it. A failure here must not
	 * stop the log lines or the session, so it is logged and dropped.
	 */
	private async recordIntegrationMcpOutcomes(
		sessionId: string,
		outcomes: McpServerOutcome[],
	): Promise<void> {
		const expected = this.mcpExpected.get(sessionId)
		if (!expected) return
		for (const outcome of outcomes) {
			const integrationId = expected.integrationByServer.get(outcome.name)
			if (!integrationId) continue
			try {
				await recordToolServerOutcome(
					this.db,
					{ integrationId, workspaceId: expected.workspaceId },
					outcome,
				)
			} catch (err) {
				logger.warn('Could not store tool server health on the integration', {
					sessionId,
					integrationId,
					error: err instanceof Error ? err.message : String(err),
				})
			}
		}
	}

	/** The cap fired (timer or chunk): still-pending servers become slow-unknown. */
	private async expireMcpHealth(sessionId: string, entry: McpHealthSession): Promise<void> {
		// The timer can outlive the session; the record is gone after teardown.
		if (entry.resolved || this.mcpHealth.get(sessionId) !== entry) return
		entry.resolved = true
		clearTimeout(entry.timer)
		try {
			for (const message of expireMcpPending(entry.servers)) {
				await this.insertSystemLog(sessionId, message)
			}
		} catch (err) {
			logger.warn('mcp health cap emit failed', {
				sessionId,
				error: err instanceof Error ? err.message : String(err),
			})
		}
	}

	/**
	 * Mark a remote agent-server session as completed or failed, or as stopped
	 * when `stoppedByUser` is set. Mirrors the relevant parts of
	 * `handleCompletion` but skips local Docker cleanup (the agent-server owns
	 * the sandbox lifecycle; the workspace is already in S3).
	 *
	 * The terminal write goes through settleSession, whose compare-and-set
	 * (status NOT IN the terminal set) means two concurrent calls for the same
	 * session — e.g. a stop request racing the agent-server's async completion
	 * report, or two racing stop requests — can never both write a terminal
	 * event. Exactly one call wins; the other no-ops.
	 *
	 * A user stop is final: it settles as user_stopped with one session_stopped
	 * event. The agent-server's own completion report that follows a stop is not
	 * a second terminal write, it only back-fills the real exit code and usage
	 * onto the stopped row (see backfillStoppedRemoteSession).
	 */
	private static readonly CAS_UPDATE_RETRIES = 3
	private static readonly CAS_UPDATE_RETRY_DELAY_MS = 150

	/**
	 * Returns `false` only when the outcome could not be confirmed at all —
	 * settling failed after retries AND the fallback read-only lookup also
	 * failed (or the row is still open), so we have no idea what state the row
	 * is in. Every other path (row settled, session not found, already resolved
	 * by a concurrent call) is a legitimate terminal outcome and returns `true`,
	 * even though no write happened in the "already resolved" cases — retrying
	 * those wouldn't change anything. Callers that can meaningfully retry (e.g.
	 * the `/complete` HTTP route, which can return a non-2xx to trigger the
	 * agent-server's own retry loop) should surface a `false` return as a
	 * failure instead of reporting success.
	 */
	async markRemoteSessionComplete(
		sessionId: string,
		exitCode: number | null,
		opts: { stoppedByUser?: boolean } = {},
	): Promise<boolean> {
		const stoppedByUser = opts.stoppedByUser ?? false

		// Extract token / cost usage from the remote session's stdout tail.
		// Unlike the local Docker path, there is no in-memory tail buffer for a
		// microsandbox session — its stdout is streamed into `session_logs` via
		// the agent-server's HTTP log-ingest endpoint, flushed before this
		// /complete signal is reported, so the DB-backed extractor is the only
		// source available here. Parser/DB failures must never block the status
		// update, so this is wrapped in its own try/catch — same pattern as the
		// local completion path in handleCompletion().
		// One read serves both the usage parse and (below) the failure
		// classification: they used to issue the identical 50-row query back to
		// back, doubling the bytes pulled from Postgres on every completion.
		let usage: SessionUsage | null = null
		let stdoutChunks: string[] = []
		let newWatermark: { logId: number; cliCost: number } | null = null
		let previousWatermarkLogId: number | null = null
		try {
			stdoutChunks = await readSessionStdoutChunks(this.db, sessionId)
			// Only the envelopes no earlier write counted: per-turn writes already saved the
			// earlier turns of a chat, and the tail read above holds just the newest turn.
			const [counted] = await this.db
				.select({
					logId: sessions.usageCountedLogId,
					cliCost: sessions.usageCountedCliCost,
				})
				.from(sessions)
				.where(eq(sessions.id, sessionId))
				.limit(1)
			previousWatermarkLogId = counted?.logId ?? null
			const uncounted = await sumUncountedResultUsage(this.db, sessionId, {
				logId: previousWatermarkLogId,
				cliCost: counted?.cliCost != null ? Number(counted.cliCost) : null,
			})
			if (uncounted) {
				usage = uncounted.usage
				newWatermark = uncounted.watermark
			} else if (previousWatermarkLogId === null) {
				usage = parseUsageFromLogChunks(stdoutChunks)
			}
		} catch (err) {
			logger.warn('Failed to read or parse usage from remote session logs', {
				sessionId,
				error: String(err),
			})
		}

		// Resolve the route-aware cost before the settle loop so every write below
		// uses the same figure. Best-effort for the same reason as the tail read:
		// stopSession() calls this after the sandbox is already dead, so a throw
		// here would surface as a spurious "stop failed" 400. On failure the
		// CLI-reported cost is used, which is the pre-existing behaviour.
		let resolvedCostUsd: number | null = usage?.totalCostUsd ?? null
		if (usage) {
			try {
				const { route, modelName } = await this.loadSessionRouteAndModel(sessionId)
				resolvedCostUsd = await resolveSessionCostUsd({ route, modelName, usage })
			} catch (err) {
				logger.warn('Failed to resolve remote session cost, using CLI-reported cost', {
					sessionId,
					error: String(err),
				})
			}
		}

		// Mirror handleCompletion's classification + failover on this path — the
		// remote completion path is what production uses, and until this existed
		// it wrote `{ exit_code }` and returned, so failover never ran (see
		// known-pitfalls.md "The Remote Completion Path Skipped Classification").
		// Tail read is best-effort: stopSession() calls this after the sandbox is
		// already dead, so a throw would surface as a spurious "stop failed" 400.
		const stdoutTail = stoppedByUser ? '' : stdoutChunks.join('')
		const failureReason: SessionResultFailureReason | null =
			!stoppedByUser && exitCode !== null
				? (classifySessionExit(stdoutTail, exitCode) ??
					// Same rule as handleCompletion: a non-zero exit nothing recognised gets an explicit
					// reason, unless a person asked for the stop.
					(exitCode !== 0 && !this.stopRequested.has(sessionId)
						? classifyUnclassifiedExit(stdoutTail)
						: null))
				: null
		if (failureReason) {
			logger.info('Remote session credit-exhaustion classified', {
				sessionId,
				reason_code: failureReason.reason_code,
				provider: failureReason.provider,
				exitCode,
			})
		}
		// §17.5 remote path (source 3 + 4 in §17.2). retry_after_seconds from the
		// agent-server /complete callback is a follow-on producer bet — for now
		// only the CLI-banner tail is available on this side, same as handleCompletion.
		const scheduledRetryAt = pickRetryAt(failureReason)
		const status = exitCode === 0 && !failureReason ? 'completed' : 'failed'
		// A stop ends as user_stopped, not failed. The explicit stop write says so
		// itself; an agent-server report can also land first (the stop RPC is still
		// in flight), in which case stopSession has already recorded the request.
		const userStopped = status === 'failed' && (stoppedByUser || this.stopRequested.has(sessionId))

		// Add this segment's usage onto the stored totals, like handleCompletion does
		// through accumulateSessionUsage: a session that was paused and resumed
		// already carries the earlier segments' usage, and the result envelope in
		// the logs only reports the last segment. stopSession()'s provisional write
		// carries no usage: the genuine report that follows reads the same logs, so
		// adding on both would count one envelope twice. The genuine report adds.
		const segmentUsage =
			usage && !stoppedByUser
				? {
						totalCostUsd:
							resolvedCostUsd != null
								? sql`COALESCE(${sessions.totalCostUsd}, 0) + ${resolvedCostUsd}`
								: undefined,
						inputTokens:
							usage.inputTokens != null
								? sql`COALESCE(${sessions.inputTokens}, 0) + ${usage.inputTokens}`
								: undefined,
						outputTokens:
							usage.outputTokens != null
								? sql`COALESCE(${sessions.outputTokens}, 0) + ${usage.outputTokens}`
								: undefined,
						cacheCreationInputTokens:
							usage.cacheCreationInputTokens != null
								? sql`COALESCE(${sessions.cacheCreationInputTokens}, 0) + ${usage.cacheCreationInputTokens}`
								: undefined,
						cacheReadInputTokens:
							usage.cacheReadInputTokens != null
								? sql`COALESCE(${sessions.cacheReadInputTokens}, 0) + ${usage.cacheReadInputTokens}`
								: undefined,
						durationMs:
							usage.durationMs != null
								? sql`COALESCE(${sessions.durationMs}, 0) + ${usage.durationMs}`
								: undefined,
						usageCountedLogId: newWatermark ? sql`${newWatermark.logId}` : undefined,
						usageCountedCliCost: newWatermark ? sql`${String(newWatermark.cliCost)}` : undefined,
					}
				: null

		// Drizzle rejects an update with nothing to set, so an envelope without any
		// usage figure leaves this null rather than an object of undefined fields.
		const usageColumns =
			segmentUsage && Object.values(segmentUsage).some((v) => v !== undefined) ? segmentUsage : null

		// A thrown DB error here must not permanently strand the session: giving
		// up immediately would skip the audit event, the terminal system log
		// (which SSE /logs/stream clients need to close), activeSessionId
		// clearing, and the queue drain below — leaving a connected client hanging
		// until the watchdog reaper eventually fires. Retry a few times with linear
		// backoff before accepting that, per the retry pattern already used for
		// transient errors in pushSessionWorkspace
		// (apps/agent-server/src/services/session-workspace.ts).
		const resolvedStatuses: string[] = [...SessionManager.TERMINAL_OR_TRANSITIONAL_STATUSES]
		let settled: SettleResult | undefined
		let alreadyResolved = false
		let rowMissing = false
		let usageApplied = false
		let pausing = false
		let settleErr: unknown
		for (let attempt = 1; attempt <= SessionManager.CAS_UPDATE_RETRIES; attempt++) {
			try {
				const [existing] = await this.db
					.select({ status: sessions.status, containerId: sessions.containerId })
					.from(sessions)
					.where(eq(sessions.id, sessionId))
					.limit(1)
				settleErr = undefined
				if (!existing) {
					rowMissing = true
					break
				}
				// stopSession records the request before its RPC and only passes
				// stoppedByUser after it returns, so a report in between shows as
				// stopRequested alone.
				const stopRequestedByUser = stoppedByUser || this.stopRequested.has(sessionId)
				// A report that finds the row waiting for dispatch belongs to the run
				// before it: the dispatcher writes containerId only when the sandbox is
				// up (markDispatched), so a waiting row has no sandbox of its own to
				// report on. A pause settles on the archive without waiting for the
				// report, so a resume can already have queued the next run when that
				// report (retried after an API blip) finally lands, and settling it
				// would end the new run before it starts. A user's stop of a session
				// still being dispatched lands here too, and must go through.
				if (
					['pending', 'queued', 'starting'].includes(existing.status) &&
					existing.containerId === null &&
					!stopRequestedByUser
				) {
					alreadyResolved = true
					break
				}
				// The report that follows a pause. The agent-server sends it after the
				// workspace is in storage, which is what makes the pause safe to settle.
				// Its exit code is that of a sandbox stopped on purpose, so it must not
				// be settled as a completion.
				if (existing.status === 'snapshotting' && !stopRequestedByUser) {
					pausing = true
					break
				}
				// A user's Stop while a pause is in flight wins: the person asked for the
				// session to end, so it settles as stopped instead of being dropped and
				// then paused. The archive the pause uploaded is left unused.
				const stopsPendingPause = existing.status === 'snapshotting' && stopRequestedByUser
				// Paused rows, and snapshotting ones unless a user Stop is ending a pending
				// pause, are not settle's to flip, so they are dropped here; the four truly
				// terminal statuses are guarded by settle's own compare-and-set.
				if (resolvedStatuses.includes(existing.status) && !stopsPendingPause) {
					alreadyResolved = true
					break
				}
				// A report for a pending pause can carry a clean exit code, so the stop is
				// not left to the exit code alone.
				const settleAsStop = userStopped || stopsPendingPause
				// Additive, so it must not be re-applied if a retry follows a settle failure.
				if (usageColumns && !usageApplied) {
					await this.db
						.update(sessions)
						.set(usageColumns)
						.where(
							and(
								eq(sessions.id, sessionId),
								notInArray(sessions.status, resolvedStatuses),
								// A per-turn write may have moved the watermark since it was read.
								newWatermark
									? sql`${sessions.usageCountedLogId} IS NOT DISTINCT FROM ${previousWatermarkLogId}`
									: undefined,
							),
						)
					usageApplied = true
				}
				// The agent-server owns the sandbox and the workspace is already in
				// S3, so settle only writes the row, the event and telemetry.
				settled = await settleSession(
					sessionId,
					{
						kind: settleAsStop ? 'stop' : status === 'completed' ? 'complete' : 'fail',
						classification: classifyExit({ userStopped: settleAsStop, status, failureReason }),
						source: settleAsStop ? 'user-stop' : 'sandbox-exit',
						exitCode: exitCode ?? undefined,
						failureReason: failureReason ?? undefined,
						retryAt: scheduledRetryAt ?? undefined,
					},
					this.buildSettleDeps({ skipStop: true, skipPush: true }),
				)
				break
			} catch (err) {
				settleErr = err
				if (attempt < SessionManager.CAS_UPDATE_RETRIES) {
					await new Promise((resolve) =>
						setTimeout(resolve, SessionManager.CAS_UPDATE_RETRY_DELAY_MS * attempt),
					)
				}
			}
		}
		if (pausing) return this.finalizeRemotePause(sessionId)
		if (settleErr) {
			// Best-effort: a DB hiccup here must not surface as a thrown error to
			// stopSession()'s caller, which would otherwise report a 400 "stop
			// failed" even though the remote sandbox kill already succeeded.
			logger.error('Failed to settle remote session after retries', {
				sessionId,
				status,
				error: String(settleErr),
			})
			// One read-only lookup to decide what the failure means.
			let fallback: { status: string } | undefined
			try {
				;[fallback] = await this.db
					.select({ status: sessions.status })
					.from(sessions)
					.where(eq(sessions.id, sessionId))
					.limit(1)
			} catch (err) {
				logger.error('Fallback session lookup after settle retries also failed — giving up', {
					sessionId,
					error: String(err),
				})
				// Unlike the no-op branches below, this means we genuinely don't know
				// the row's state — the DB is unreachable, not just "already
				// resolved." A caller that can retry should treat this as a failure.
				return false
			}
			if (!fallback) {
				rowMissing = true
			} else if (resolvedStatuses.includes(fallback.status)) {
				// Another call resolved this session while our retries were failing.
				alreadyResolved = true
			} else {
				// The row is still open and settling keeps failing. Say so, so a caller
				// that can retry (the /complete route) does.
				return false
			}
		}

		this.stopRequested.delete(sessionId)

		// Nothing to settle: the session doesn't exist, was already terminal or
		// transitional (this call lost the race, or is a stale retry), or settle
		// lost the compare-and-set to a concurrent writer.
		if (rowMissing || alreadyResolved || !settled || settled.alreadySettled) {
			await this.handleDroppedRemoteReport(sessionId, exitCode, stoppedByUser, usageColumns)
			return true
		}

		let updated: typeof sessions.$inferSelect | undefined
		try {
			;[updated] = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
		} catch (err) {
			logger.warn('Failed to re-read remote session after settle', {
				sessionId,
				error: String(err),
			})
		}
		if (!updated) return true

		try {
			if (!(await this.hasOtherActiveSessions(updated.actorId, sessionId))) {
				await this.db
					.update(actors)
					.set({
						agentState: status === 'completed' || userStopped ? 'idle' : 'failed',
						agentStateUpdatedAt: new Date(),
						updatedAt: new Date(),
					})
					.where(eq(actors.id, updated.actorId))
			}
		} catch (err) {
			logger.warn('Failed to sync agentState for remote session', { sessionId, error: String(err) })
		}

		// The terminal event, the return to the session that started this one and
		// `$ai_generation` all come from settleSession above.

		// G1: mirror the terminal `agent_session_completed` emission from the
		// local-Docker path (handleCompletion). This runs on every remote
		// session's terminal transition — the production path for every
		// dispatch-created session — so the skill-provisioning counts recorded
		// at start (and updated by `recordSkillStagingResult`) reach PostHog
		// on both the started and completed events. Best-effort. A user stop has
		// no outcome in that event's vocabulary; settle's unified event carries it.
		if (!userStopped) void this.emitCompletedWithSkills(updated, status)

		if (status === 'failed' && !userStopped && endsInClaudeAuthDeath(stdoutTail)) {
			reportClaudeSessionAuthDeath({
				sessionId,
				workspaceId: updated.workspaceId,
				config: updated.config as Record<string, unknown> | null,
				startedAt: updated.startedAt,
			})
		}

		if (status === 'failed' && !userStopped) {
			await this.markApiKeyOutOfCreditOnExit(updated, failureReason)
			await this.maybeRetryClaudeOAuthOnNextSlot({
				session: updated,
				failureReason,
				stdoutTail,
			}).catch((err) =>
				logger.warn('Failed to retry remote Claude OAuth session on the next subscription', {
					sessionId,
					error: String(err),
				}),
			)
		}

		// Terminal system log is required for SSE /logs/stream clients to close.
		const terminalLogMessage = stoppedByUser
			? 'Session stopped — explicitly stopped, exit code not yet known'
			: `Session ${userStopped ? 'stopped' : status} with exit code ${exitCode}`
		await this.insertSystemLog(sessionId, terminalLogMessage).catch((err) => {
			logger.error('Failed to write terminal system log for remote session', {
				sessionId,
				error: String(err),
			})
			this.emit('log', {
				sessionId,
				logId: -Date.now(),
				stream: 'system',
				data: terminalLogMessage,
			})
		})

		// Mirror handleCompletion (line 3340) — record the terminal
		// runtime_session_ended payload on the successful transition. Without this
		// the production remote-dispatch path is invisible on PostHog and the
		// bet's Criterion 3 numerator undercounts.
		// Best-effort: recordSessionEnded is fail-open internally, but keep the
		// call inside a try/catch so any future signature change can't surface
		// as a spurious "stop failed" 400 to stopSession()'s caller.
		try {
			const endReason: RuntimeEndReason = stoppedByUser
				? 'user_stopped'
				: status === 'completed'
					? 'completed'
					: failureReason
						? 'irrecoverable'
						: 'failed'
			this.telemetry.recordSessionEnded({
				sessionId,
				endReason,
				durationMs: elapsedMs(updated.startedAt, updated.createdAt),
				agentServerUrl: LOCAL_RUNTIME_BUCKET,
				contextObjectId: updated.initiatedFromObjectId,
			})
		} catch (err) {
			logger.warn('Failed to record runtime_session_ended for remote session', {
				sessionId,
				error: String(err),
			})
		}

		await this.clearActiveSession(sessionId)
		sessionGithubLogClassifier.unregisterSession(sessionId)
		thinkingRowThrottle.forget(sessionId)
		sessionLogRedactor.forget(sessionId)
		await this.drainQueue(updated.workspaceId).catch((err) =>
			logger.error('Failed to drain queue after remote session completion', { error: String(err) }),
		)

		logger.info(`Remote session ${userStopped ? 'stopped' : status}: ${sessionId}`, {
			exitCode,
			stoppedByUser,
		})
		return true
	}

	/**
	 * A completion signal that found nothing to settle. Surfacing it as a warning
	 * is what makes a dropped exit code (see
	 * docs/runbooks/agent-session-failures-2026-08-11.md, Issue 3) diagnosable
	 * from app logs alone instead of requiring host log spelunking.
	 *
	 * One case is not a plain drop: the agent-server's own report arriving after
	 * the user stopped the session. That stop already settled the row as
	 * user_stopped (one event, final), but the report is the only source of the
	 * real exit code and the final usage, so it is written onto the stopped row
	 * without touching its status or emitting a second event.
	 */
	private async handleDroppedRemoteReport(
		sessionId: string,
		exitCode: number | null,
		stoppedByUser: boolean,
		usageColumns: Record<string, SQL | undefined> | null,
	): Promise<void> {
		let existing: typeof sessions.$inferSelect | undefined
		try {
			;[existing] = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
		} catch (err) {
			logger.warn('Failed to look up session while logging a dropped completion signal', {
				sessionId,
				error: String(err),
			})
		}
		logger.warn('Completion signal dropped — session already terminal or not found', {
			sessionId,
			droppedExitCode: exitCode,
			droppedStoppedByUser: stoppedByUser,
			currentStatus: existing?.status ?? null,
			currentResult: existing?.result ?? null,
		})

		if (stoppedByUser || existing?.status !== 'user_stopped') return
		try {
			await this.db
				.update(sessions)
				.set({
					result: sql`COALESCE(${sessions.result}, '{}'::jsonb) || ${JSON.stringify({ exit_code: exitCode })}::jsonb`,
					updatedAt: new Date(),
					...(usageColumns ?? {}),
				})
				.where(and(eq(sessions.id, sessionId), eq(sessions.status, 'user_stopped')))
			if (usageColumns) evictBillingUsage(existing.workspaceId)
		} catch (err) {
			logger.warn('Failed to back-fill exit code and usage onto a stopped remote session', {
				sessionId,
				error: String(err),
			})
		}
	}

	/** Clear activeSessionId on any object linked to this session. */
	/**
	 * Delete session logs older than the retention window — but only for
	 * NON-interactive sessions.
	 *
	 * Interactive sessions are exempt entirely: their logs are the activity
	 * trace shown under each message in a chat, so pruning them silently guts
	 * the history of conversations the user can still open and read.
	 *
	 * Driven off `sessions` rather than a predicate on `session_logs`. The
	 * previous implementation was a single unbounded `DELETE FROM session_logs
	 * WHERE created_at < cutoff` on every 60s watchdog tick — a seq scan of the
	 * largest table in the database sixty times an hour, since no index leads
	 * with `created_at`. Adding an interactive/non-interactive condition on top
	 * of that shape would only have made it worse. Selecting candidate sessions
	 * first means each delete is an index scan on
	 * `session_logs_session_idx (session_id, created_at)` with a bounded blast
	 * radius, and interactive sessions never enter the candidate set at all.
	 *
	 * Each session is marked (`logs_pruned_at`) once its old logs are gone, and
	 * the candidate query reads only unmarked sessions, in short slices. Without
	 * the mark the query re-read every old session on every run: 11 to 20 s on
	 * production (5 Nov), where about 124,000 old sessions were walked to find
	 * the 68 that still held logs. A session that completed before the cutoff
	 * gets no new logs, so a mark does not go stale.
	 */
	private async pruneSessionLogs(): Promise<void> {
		const now = Date.now()
		if (now - this.lastLogPruneAt < SessionManager.LOG_PRUNE_INTERVAL_MS) return
		this.lastLogPruneAt = now

		// YouTube data has its own retention (30 days even for chats, all of it once the integration
		// is gone). Isolated so a failure here never stops the general sweep below.
		await sweepYoutubeSessionLogs(this.db).catch((err) =>
			logger.warn('YouTube session log sweep failed', {
				error: err instanceof Error ? err.message : String(err),
			}),
		)

		const cutoff = new Date(now - SessionManager.LOG_RETENTION_MS)
		let checked = 0
		let pruned = 0
		let deleted = 0
		for (let slices = 0; slices < SessionManager.LOG_PRUNE_SLICES_PER_RUN; slices++) {
			// A range scan on sessions_logs_unpruned_idx, which holds only the sessions this
			// predicate selects.
			const slice = await this.db
				.select({ id: sessions.id })
				.from(sessions)
				.where(
					and(
						eq(sessions.interactive, false),
						isNotNull(sessions.completedAt),
						isNull(sessions.logsPrunedAt),
						lt(sessions.completedAt, cutoff),
					),
				)
				.orderBy(asc(sessions.completedAt))
				.limit(SessionManager.LOG_PRUNE_SLICE)
			if (slice.length === 0) break
			const sliceIds = slice.map((row) => row.id)

			// Of this slice, the sessions that still hold logs past the cutoff. Interpolate the ISO
			// string, not the Date: inside a raw `sql` template there is no column to infer the
			// type mapping from, so a Date object reaches the driver unmapped and throws.
			const holding = await this.db
				.select({ id: sessions.id })
				.from(sessions)
				.where(
					and(
						inArray(sessions.id, sliceIds),
						sql`EXISTS (SELECT 1 FROM session_logs WHERE session_logs.session_id = sessions.id AND session_logs.created_at < ${cutoff.toISOString()}::timestamptz)`,
					),
				)
			for (const row of holding) {
				const rows = await this.db
					.delete(sessionLogs)
					.where(and(eq(sessionLogs.sessionId, row.id), lt(sessionLogs.createdAt, cutoff)))
					.returning({ id: sessionLogs.id })
				deleted += rows.length
			}

			// Mark the whole slice, sessions that had no old logs included: that is what keeps the
			// next run from reading them again. A session whose delete threw above is not marked
			// (the error leaves this loop) and is picked up again next run.
			await this.db
				.update(sessions)
				.set({ logsPrunedAt: new Date(now) })
				.where(inArray(sessions.id, sliceIds))
			checked += sliceIds.length
			pruned += holding.length
			if (slice.length < SessionManager.LOG_PRUNE_SLICE) break
		}

		if (checked === 0) return
		logger.info(
			`Pruned ${deleted} session log rows across ${pruned} of ${checked} completed non-interactive sessions checked`,
		)
	}

	private async clearActiveSession(sessionId: string): Promise<void> {
		this.flushLaunchStartEvent(sessionId)
		this.turnFinalizer.forgetSession(sessionId)
		this.chatRotation.forget(sessionId)
		this.turnSizeObservers.delete(sessionId)
		this.compactionLoopStopped.delete(sessionId)
		forgetSessionContextSize(sessionId)
		this.mcpHealthBuffers.delete(sessionId)
		clearTimeout(this.mcpHealth.get(sessionId)?.timer)
		this.mcpHealth.delete(sessionId)
		this.mcpExpected.delete(sessionId)
		await this.db
			.update(objects)
			.set({ activeSessionId: null, updatedAt: new Date() })
			.where(eq(objects.activeSessionId, sessionId))
			.catch((err) =>
				logger.warn('Failed to clear activeSessionId', { sessionId, error: String(err) }),
			)
	}
}
