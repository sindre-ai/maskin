import type { Database } from '@maskin/db'
import { sessions, workspaceAiUsage } from '@maskin/db/schema'
import { PAID_PLANS, type PaidPlan, type SessionResultFailureReason } from '@maskin/shared'
import { and, eq, gte, or, sql } from 'drizzle-orm'
import { notifyPlanLimitReached } from '../services/plan-limit-email'
import { type EuOnlyRefusalReason, trackEuOnlyCallRefused } from './analytics/eu-only-events'
import { trackPlanLimitReached } from './analytics/plan-limit-events'
import {
	API_KEY_CREDIT_MARK_WINDOW_MS,
	checkApiKeyCreditMark,
	clearStaleApiKeyCreditMark,
} from './api-key-credit-mark'
import { DEFAULT_PERIOD_LENGTH_MS, resolvePlanCapCents } from './billing-defaults'
import {
	type SubscriptionProbe,
	type UnusableCredentialInfo,
	isClaudeFailoverEnabled,
	isTransientCredentialError,
	resolveClaudeCredentialsWithFailover,
} from './claude-failover'
import { isClaudePlatformRefreshEnabled, readClaudeLaunchBufferMs } from './claude-oauth'
import { type OAuthSlotKind, readSlots, resolveActiveSlot } from './claude-oauth-slots'
import {
	DEVICE_PINNED_TOOLS,
	DEVICE_REACHABILITY_TIMEOUT_MS,
	DEVICE_REPEATED_CALL_LIMIT,
	DEVICE_SILENCE_LIMIT_MS,
	customEndpointServesAllSessions,
	deviceFailureReason,
	onDeviceAllowList,
	probeDeviceEndpoint,
} from './device-route'
import { isEnterprise } from './enterprise'
import {
	EU_ONLY_UNREADABLE_MESSAGE,
	euOnlyConfigProblem,
	euOnlyIncompleteMessage,
	euOnlyProviderMessage,
	euOnlyRegion,
	isEuOnlyLlm,
} from './eu-only-llm'
import { FLAGS, isFlagEnabledForWorkspace } from './feature-flags'
import { logger } from './logger'
import {
	type CatalogModel,
	DEFAULT_MODEL_TIER,
	FUNDED_DEFAULT_MODEL,
	deviceModel,
	effortFor,
	getCatalogModel,
	profileForModelId,
	thinkingOffFor,
	tierModel,
	withContextWindow,
} from './model-catalog'
import type { WorkspaceSettings } from './types'
import { SecretUnreadableError, openSecret } from './workspace-secrets'

const DEFAULT_CHAT_MODEL: Record<'anthropic' | 'openai' | 'ollama', string> = {
	anthropic: 'claude-haiku-4-5-20251001',
	openai: 'gpt-4o-mini',
	ollama: 'llama3',
}

/**
 * The Claude-subscription route runs this model at this effort when the agent
 * names no catalog model (the Standard tier, see model-catalog.ts). Other
 * routes (custom endpoints, API keys) never receive the effort —
 * `MASKIN_CLAUDE_EFFORT` is read by docker/agent-base/agent-run.sh and turned
 * into `--effort`. The Maskin-funded route sets its own, lower effort (see the
 * DeepSeek entry in model-catalog.ts).
 */
export const CLAUDE_SUBSCRIPTION_MODEL = 'claude-sonnet-5-5'
export const CLAUDE_SUBSCRIPTION_EFFORT = 'high'

export const LLM_ROUTE_CUSTOM = 'workspace_custom'
export const LLM_ROUTE_OAUTH = 'claude_oauth'
export const LLM_ROUTE_API_KEY = 'workspace_api_key'
export const LLM_ROUTE_AGENT = 'agent_api_key'
export const LLM_ROUTE_MASKIN_PLAN = 'maskin_plan'
/** EU-only model calls: Claude on AWS Bedrock through an EU inference profile. See eu-only-llm.ts. */
export const LLM_ROUTE_BEDROCK_EU = 'bedrock_eu'

export type LlmRoute =
	| typeof LLM_ROUTE_CUSTOM
	| typeof LLM_ROUTE_OAUTH
	| typeof LLM_ROUTE_API_KEY
	| typeof LLM_ROUTE_AGENT
	| typeof LLM_ROUTE_MASKIN_PLAN
	| typeof LLM_ROUTE_BEDROCK_EU

/**
 * Workspaces on these plans are routed through Maskin's funded OR account.
 * Trial is included so BYO-LLM-less users can try the product without their
 * own credentials — capped low via `MASKIN_TRIAL_HARD_CAP_USD_CENTS`.
 */
const MASKIN_PLAN_ROUTED_PLANS = new Set<string>(['trial', ...PAID_PLANS])

/**
 * True when Maskin funds this workspace's LLM usage. Every route that reaches
 * for `MASKIN_FALLBACK_OPENROUTER_KEY` on a workspace's behalf must be gated
 * on this — a `enterprise` workspace pays for its own credentials by definition,
 * so silently spending Maskin's OpenRouter account for it is both a billing
 * leak and a violation of the entitlement the customer bought.
 */
function isMaskinPlanRouted(billing: WorkspaceSettings['billing']): boolean {
	return MASKIN_PLAN_ROUTED_PLANS.has(billing?.plan ?? 'trial')
}

export interface LlmRoutingResult {
	route: LlmRoute
	/** Env vars to merge into the container environment. */
	envVars: Record<string, string>
	oauthSlot?: OAuthSlotKind
	/**
	 * Access-token expiry (epoch ms) the container launched with. Set only when the
	 * refresh token was withheld from it, so the settle path can tell a session
	 * that outlived its token from a genuinely rejected credential.
	 */
	oauthExpiresAt?: number
	/**
	 * The model that will actually run this session, set on every route so the
	 * caller can stamp `sessions.model_name` at spawn. The local cost resolver
	 * prices maskin_plan and workspace_custom usage from OpenRouter's pricing
	 * table keyed on this value; Claude Code's own `total_cost_usd` stays ground
	 * truth for `claude_oauth` and the API-key routes, whatever is stamped.
	 */
	modelName?: string
	/**
	 * Where `modelName` came from: the trigger or session start that named it, the agent's own
	 * setting, the tier default, or workspace config.
	 */
	modelSource?: ModelSource
	/**
	 * Where the model runs, when that is not Maskin's to host ("your machine" for a laptop model).
	 * Set only on the laptop route. The session record and agent_session_completed carry it, and
	 * it is what tells a laptop session apart from any other workspace_custom session.
	 */
	location?: string
}

export type ModelSource = 'trigger' | 'session' | 'agent' | 'tier' | 'workspace'

/** The sources a model can be requested from, ahead of the agent's own setting. */
export type RequestedModelSource = 'trigger' | 'session'

export const MODEL_SOURCES: readonly ModelSource[] = [
	'trigger',
	'session',
	'agent',
	'tier',
	'workspace',
]

/** Where a requested model rides on `sessions.config`, from the trigger runner to the launch. */
export const REQUESTED_MODEL_CONFIG_KEY = 'requested_model'

/** The config entry that carries a trigger's model onto the session it starts. */
export function requestedModelConfig(
	model: unknown,
	source: RequestedModelSource,
): Record<string, RequestedModel> | undefined {
	const id = typeof model === 'string' ? model.trim() : ''
	return id ? { [REQUESTED_MODEL_CONFIG_KEY]: { model: id, source } } : undefined
}

/** Reads the requested model back off a session's config; null when absent or malformed. */
export function readRequestedModel(config: unknown): RequestedModel | null {
	const raw = (config as Record<string, unknown> | null | undefined)?.[REQUESTED_MODEL_CONFIG_KEY]
	if (typeof raw !== 'object' || raw === null) return null
	const { model, source } = raw as { model?: unknown; source?: unknown }
	if (typeof model !== 'string' || !model.trim()) return null
	if (source !== 'trigger' && source !== 'session') return null
	return { model: model.trim(), source }
}

/** The model a session started on, handed back in on resume so it never changes mid-session. */
export interface PinnedModel {
	model: string
	source: ModelSource
}

/**
 * A model asked for by the thing that started the session: the trigger that fired, or the session
 * start itself. Wins over the agent's setting and loses to a pinned (resumed) model.
 */
export interface RequestedModel {
	model: string
	source: RequestedModelSource
}

export interface FallbackConfig {
	apiKey?: string
	baseUrl?: string
	model?: string
	smallModel?: string
	/**
	 * Lower-case substrings of model ids that cannot read images. Unset means the
	 * model's catalog profile decides (textOnly); an empty list turns image
	 * stripping off.
	 */
	textOnlyModels?: string[]
	/**
	 * Ask OpenRouter to route in-process chat calls to zero-data-retention
	 * endpoints only. Off unless MASKIN_FALLBACK_ZDR is "true" or "1".
	 */
	zdr: boolean
	/**
	 * The only OpenRouter providers allowed to serve a funded request, sent as
	 * provider.only. From MASKIN_FALLBACK_PROVIDER_ONLY (comma separated); unset
	 * uses DEFAULT_ONLY_PROVIDERS, empty or "none" lifts the restriction.
	 */
	onlyProviders: string[]
	/**
	 * OpenRouter provider names that must never serve a funded request, sent as
	 * provider.ignore. From MASKIN_FALLBACK_PROVIDER_IGNORE (comma separated).
	 */
	ignoreProviders: string[]
	/**
	 * Cancel and retry a funded streamed request whose first token takes longer
	 * than this many milliseconds (strip-images-proxy.js, in the agent container).
	 * From MASKIN_FALLBACK_TTFT_TIMEOUT_MS; unset uses DEFAULT_TTFT_TIMEOUT_MS,
	 * 0 or "none" turns the guard off. Undefined here means off.
	 */
	ttftTimeoutMs?: number
	/**
	 * Send MCP tools to the model by name only and let the agent load a
	 * definition when it needs one (tool-loader.js, in the agent container). The
	 * funded route has no tool search of its own. Off unless
	 * MASKIN_FALLBACK_TOOL_LOADER is "true" or "1" (unsetting it is the
	 * rollback, no image rebuild).
	 */
	toolLoader?: boolean
}

/** The subset of OpenRouter's request-body "provider" object Maskin sends. */
export interface ProviderPrefs {
	zdr?: true
	only?: string[]
	ignore?: string[]
}

/** Undefined when no preference is configured, so callers send no "provider" at all. */
export function buildProviderPrefs(fallback: FallbackConfig): ProviderPrefs | undefined {
	const prefs: ProviderPrefs = {}
	if (fallback.zdr) prefs.zdr = true
	if (fallback.onlyProviders?.length) prefs.only = fallback.onlyProviders
	if (fallback.ignoreProviders?.length) prefs.ignore = fallback.ignoreProviders
	return Object.keys(prefs).length > 0 ? prefs : undefined
}

export interface AgentLlmConfig {
	provider?: string | null
	apiKey?: string | null
	model?: string | null
}

/*
 * Which models get image blocks swapped for a text note by the strip-images
 * proxy in the agent container is decided by the model's catalog profile
 * (textOnly in model-catalog.ts): a new text-only model is a catalog change.
 * MASKIN_TEXT_ONLY_MODELS (comma separated substrings of model ids) overrides the
 * profile when set; empty or "none" is the kill switch that turns stripping off.
 */

/**
 * OpenRouter providers (slugs, as OpenRouter spells them in provider.only) that
 * may serve a funded request. Chosen on measured time to first token and tok/s:
 * most other hosts of the fallback model were 10-30s to first token at 5-25
 * tok/s. MASKIN_FALLBACK_PROVIDER_ONLY (comma separated) overrides it; empty or
 * "none" lifts the restriction. A model the host does not serve fails with a 404
 * ("no endpoints found") instead of falling back to a slow host. GMICloud was
 * dropped in November 2026: the OpenRouter account now enforces zero data
 * retention and GMICloud is not on that list, so it always 404'd.
 */
export const DEFAULT_ONLY_PROVIDERS = ['digitalocean']

/**
 * A funded request that has produced no token after this long is cancelled and
 * retried once, then sent to the other allowed provider if there is more than one
 * (two tries there). The last try has no timeout, so a request that is slow
 * everywhere is still served. Measured first tokens on DigitalOcean: 1-3s, so
 * 8s leaves headroom and still catches the stalls.
 */
export const DEFAULT_TTFT_TIMEOUT_MS = 8000

function readTtftTimeoutMs(env: NodeJS.ProcessEnv): number {
	const raw = env.MASKIN_FALLBACK_TTFT_TIMEOUT_MS?.trim()
	if (raw === undefined || raw === '') return DEFAULT_TTFT_TIMEOUT_MS
	if (raw.toLowerCase() === 'none') return 0
	const ms = Number(raw)
	return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0
}

function readOnlyProviders(env: NodeJS.ProcessEnv): string[] {
	const raw = env.MASKIN_FALLBACK_PROVIDER_ONLY
	if (raw === undefined) return DEFAULT_ONLY_PROVIDERS
	if (raw.trim().toLowerCase() === 'none') return []
	return raw
		.split(',')
		.map((p) => p.trim())
		.filter(Boolean)
}

function readTextOnlyModels(env: NodeJS.ProcessEnv): string[] | undefined {
	const raw = env.MASKIN_TEXT_ONLY_MODELS
	if (raw === undefined) return undefined
	if (raw.trim().toLowerCase() === 'none') return []
	return raw
		.split(',')
		.map((p) => p.trim().toLowerCase())
		.filter(Boolean)
}

/**
 * Reads MASKIN_FALLBACK_* env vars that configure the operator's OpenRouter
 * account used for the maskin_plan route. Only "available" when
 * MASKIN_FALLBACK_OPENROUTER_KEY is set.
 */
export function readFallbackConfig(env: NodeJS.ProcessEnv = process.env): FallbackConfig {
	return {
		apiKey: env.MASKIN_FALLBACK_OPENROUTER_KEY?.trim() || undefined,
		baseUrl: env.MASKIN_FALLBACK_BASE_URL?.trim() || 'https://openrouter.ai/api',
		model: env.MASKIN_FALLBACK_MODEL?.trim() || 'deepseek/deepseek-v4.1-flash',
		smallModel:
			env.MASKIN_FALLBACK_SMALL_MODEL?.trim() ||
			env.MASKIN_FALLBACK_MODEL?.trim() ||
			'deepseek/deepseek-v4.1-flash',
		textOnlyModels: readTextOnlyModels(env),
		zdr: ['true', '1'].includes(env.MASKIN_FALLBACK_ZDR?.trim().toLowerCase() ?? ''),
		onlyProviders: readOnlyProviders(env),
		ignoreProviders: (env.MASKIN_FALLBACK_PROVIDER_IGNORE ?? '')
			.split(',')
			.map((p) => p.trim())
			.filter(Boolean),
		ttftTimeoutMs: readTtftTimeoutMs(env),
		toolLoader: ['true', '1'].includes(env.MASKIN_FALLBACK_TOOL_LOADER?.trim().toLowerCase() ?? ''),
	}
}

/**
 * Legacy blended token rate, in tokens per USD CENT, used only when a
 * maskin_plan session's model can't be priced from OpenRouter's table (no
 * model name recorded, an unpublished model, or the catalogue being
 * unreachable). Real per-token cost is always preferred; this exists so a
 * session whose model can't be resolved doesn't silently read as $0 of usage.
 *
 * Calibrated to the maskin_plan fallback model's scale rather than Anthropic's:
 * `deepseek/deepseek-v4-flash` publishes $0.00000007/prompt token (≈142,857
 * tokens/cent) and $0.00000014/completion token (≈71,428/cent). A conservative
 * 200,000 tokens/cent for a prompt-heavy blend keeps the estimate from
 * over-charging while staying the right order of magnitude — the previous
 * 16,000/cent was an Anthropic-scale figure that over-billed maskin_plan
 * sessions by roughly an order of magnitude.
 */
export const LEGACY_TOKENS_PER_USD_CENT = 200_000

/**
 * Rounds a cents amount up to a whole cent after clearing IEEE754 dust.
 *
 * A bare `Math.ceil` on a float cents figure over-bills by a whole cent
 * whenever the multiplication lands a hair ABOVE an exact integer, which it
 * does for the most ordinary of prices: `10.05 * 100` is
 * `1005.0000000000001` in IEEE754, so `Math.ceil` returns 1006 and charges a
 * cent that was never spent. (`10.01` and `10.30` happen to land exactly, so
 * the bug is invisible on most values — it is not a rounding preference, it
 * is a defect that fires on an arbitrary subset of amounts.)
 *
 * Snapping to 6 decimal places first discards only that dust. Genuine
 * sub-cent usage still rounds up as intended: the sole producer of fractional
 * cents here is the token-rate fallback, whose smallest non-zero output is
 * `1 / LEGACY_TOKENS_PER_USD_CENT` = 5e-6 cents — above the 1e-6 snapping
 * threshold, though by a narrower margin than the pre-rename rate.
 */
export function ceilCents(cents: number): number {
	return Math.ceil(Number(cents.toFixed(6)))
}

/**
 * The rows the plan usage total is built from: the workspace's maskin_plan
 * sessions since `periodStartMs` (all-time when undefined). Shared by the
 * total and by the per-model/agent/flow breakdown so the parts are cut from
 * exactly the rows the total sums.
 */
export function planUsageConds(workspaceId: string, periodStartMs?: number) {
	const conds = [
		eq(sessions.workspaceId, workspaceId),
		// Inlined as a literal rather than a bind parameter: sessions_ws_plan_usage_idx
		// is a partial index on this exact predicate. A per-execution plan can match a
		// bound value, but a generic (cached) plan can only prove a match against a
		// literal. LLM_ROUTE_MASKIN_PLAN is a code constant, never user input.
		sql`${sessions.config}->>'llm_route' = ${sql.raw(`'${LLM_ROUTE_MASKIN_PLAN}'`)}`,
	]
	if (periodStartMs !== undefined) {
		conds.push(gte(sessions.createdAt, new Date(periodStartMs)))
	}
	return and(...conds)
}

/**
 * The rows of `workspace_ai_usage` that count toward plan usage: spend on the
 * Maskin-funded account that is not part of a session (transcribe_file). Same
 * period rule as `planUsageConds`. Every row there is plan spend by definition,
 * so no route filter is needed.
 */
export function aiUsageConds(workspaceId: string, periodStartMs?: number) {
	const conds = [eq(workspaceAiUsage.workspaceId, workspaceId)]
	if (periodStartMs !== undefined) {
		conds.push(gte(workspaceAiUsage.createdAt, new Date(periodStartMs)))
	}
	return and(...conds)
}

/** `numeric` comes back from postgres.js as a string; a bad read must never become NaN cents. */
export function usdToCents(usd: string | number | null | undefined): number {
	const cents = Number(usd ?? 0) * 100
	return Number.isFinite(cents) && cents > 0 ? cents : 0
}

/** One session's cost in (fractional) USD cents: its reported cost, else the token-rate estimate. */
export function sessionUsageCents(row: {
	totalCostUsd: string | null
	inputTokens: number | null
	outputTokens: number | null
}): number {
	const reportedUsd = row.totalCostUsd !== null ? Number(row.totalCostUsd) : Number.NaN
	if (Number.isFinite(reportedUsd) && reportedUsd > 0) return reportedUsd * 100
	const tokens = (row.inputTokens ?? 0) + (row.outputTokens ?? 0)
	return tokens / LEGACY_TOKENS_PER_USD_CENT
}

/**
 * Sums actual dollar cost (in USD cents, rounded up) across the workspace's
 * maskin_plan sessions since `periodStart` (or all-time when undefined — used
 * for trial buckets that don't have a billing period yet). Prefers each
 * session's own reported `total_cost_usd` (populated from the CLI's own
 * reported cost, so it reflects whichever model actually ran) and falls back
 * to a flat token-rate estimate only for sessions that never reported one.
 * Tracking dollars instead of raw tokens is what lets different agents run
 * different models — each with a different $/token ratio — without the cap
 * silently over- or under-counting usage. The route filter is what makes
 * paid + trial usage cheap to query, even as the sessions table grows.
 */
export async function getWorkspacePlanUsdCentsUsage(
	// `Pick<…, 'select'>` (the `Queryable` shape from lib/workspace-capacity.ts)
	// rather than `Database` so callers can pass a `tx`. credit-billing.ts must
	// read this INSIDE its row-locked transaction — reading it outside would
	// let a concurrent debit change the cumulative total between the read and
	// the write.
	db: Pick<Database, 'select'>,
	workspaceId: string,
	periodStartMs?: number,
): Promise<number> {
	const rows = await db
		.select({
			totalCostUsd: sessions.totalCostUsd,
			inputTokens: sessions.inputTokens,
			outputTokens: sessions.outputTokens,
		})
		.from(sessions)
		.where(planUsageConds(workspaceId, periodStartMs))

	let totalCents = 0
	for (const row of rows) totalCents += sessionUsageCents(row)

	// Spend that has no session (transcribe_file) is summed in the database: a
	// long-lived workspace can hold many small rows and only the total is needed.
	const [aiUsage] = await db
		.select({ total: sql<string>`COALESCE(SUM(${workspaceAiUsage.costUsd}), 0)` })
		.from(workspaceAiUsage)
		.where(aiUsageConds(workspaceId, periodStartMs))
	totalCents += usdToCents(aiUsage?.total)

	// Round once on the aggregate, not per-row, so small per-session fractions
	// of a cent don't compound into meaningfully over-counted usage.
	return ceilCents(totalCents)
}

export interface PlanTokenUsage {
	inputTokens: number
	outputTokens: number
	sessionCount: number
}

/**
 * Input and output tokens and the session count of the same maskin_plan sessions
 * `getWorkspacePlanUsdCentsUsage` sums since `periodStartMs`, so a token figure
 * always sits next to the dollar total it belongs to. Product analytics only:
 * it is never shown to a customer.
 */
export async function getWorkspacePlanTokenUsage(
	db: Pick<Database, 'select'>,
	workspaceId: string,
	periodStartMs?: number,
): Promise<PlanTokenUsage> {
	const [row] = await db
		.select({
			inputTokens: sql<string>`COALESCE(SUM(${sessions.inputTokens}), 0)`,
			outputTokens: sql<string>`COALESCE(SUM(${sessions.outputTokens}), 0)`,
			sessionCount: sql<string>`COUNT(*)`,
		})
		.from(sessions)
		.where(planUsageConds(workspaceId, periodStartMs))
	return {
		inputTokens: Number(row?.inputTokens ?? 0),
		outputTokens: Number(row?.outputTokens ?? 0),
		sessionCount: Number(row?.sessionCount ?? 0),
	}
}

export interface PlanUsageWindow {
	workspaceId: string
	periodStartMs?: number
}

export interface PlanUsage extends PlanTokenUsage {
	usdCents: number
}

// How many workspaces one grouped read covers, so the OR of period conditions stays small.
const PLAN_USAGE_CHUNK = 200

/**
 * The plan usage of many workspaces in two grouped reads (sessions, and spend with no
 * session) per chunk, not the eight or so per workspace `getWorkspacePlanUsdCentsUsage` and
 * `getWorkspacePlanTokenUsage` run. Each workspace is measured over its own period with the
 * same conditions (`planUsageConds`, `aiUsageConds`), the same per-session cost rule
 * (`sessionUsageCents`, written out in SQL) and the same one rounding on the aggregate as
 * `getWorkspacePlanUsdCentsUsage`, so the figures equal the usage page's. A workspace with no
 * rows is absent from the result. Product analytics only.
 */
export async function getPlanUsageForWorkspaces(
	db: Pick<Database, 'select'>,
	windows: PlanUsageWindow[],
): Promise<Map<string, PlanUsage>> {
	const out = new Map<string, PlanUsage>()
	for (let i = 0; i < windows.length; i += PLAN_USAGE_CHUNK) {
		const chunk = windows.slice(i, i + PLAN_USAGE_CHUNK)
		const sessionConds = or(...chunk.map((w) => planUsageConds(w.workspaceId, w.periodStartMs)))
		const aiConds = or(...chunk.map((w) => aiUsageConds(w.workspaceId, w.periodStartMs)))
		const [sessionRows, aiRows] = await Promise.all([
			db
				.select({
					workspaceId: sessions.workspaceId,
					// Per session: its reported cost, else the token-rate estimate (sessionUsageCents).
					cents: sql<string>`COALESCE(SUM(CASE WHEN ${sessions.totalCostUsd} > 0 THEN ${sessions.totalCostUsd} * 100 ELSE (COALESCE(${sessions.inputTokens}, 0) + COALESCE(${sessions.outputTokens}, 0))::numeric / ${LEGACY_TOKENS_PER_USD_CENT} END), 0)`,
					inputTokens: sql<string>`COALESCE(SUM(${sessions.inputTokens}), 0)`,
					outputTokens: sql<string>`COALESCE(SUM(${sessions.outputTokens}), 0)`,
					sessionCount: sql<string>`COUNT(*)`,
				})
				.from(sessions)
				.where(sessionConds)
				.groupBy(sessions.workspaceId),
			db
				.select({
					workspaceId: workspaceAiUsage.workspaceId,
					total: sql<string>`COALESCE(SUM(${workspaceAiUsage.costUsd}), 0)`,
				})
				.from(workspaceAiUsage)
				.where(aiConds)
				.groupBy(workspaceAiUsage.workspaceId),
		])
		const cents = new Map<string, number>()
		for (const row of sessionRows) {
			cents.set(row.workspaceId, Number(row.cents))
			out.set(row.workspaceId, {
				usdCents: 0,
				inputTokens: Number(row.inputTokens),
				outputTokens: Number(row.outputTokens),
				sessionCount: Number(row.sessionCount),
			})
		}
		for (const row of aiRows) {
			cents.set(row.workspaceId, (cents.get(row.workspaceId) ?? 0) + usdToCents(row.total))
			if (!out.has(row.workspaceId)) {
				out.set(row.workspaceId, { usdCents: 0, inputTokens: 0, outputTokens: 0, sessionCount: 0 })
			}
		}
		for (const [workspaceId, usage] of out) {
			if (cents.has(workspaceId)) usage.usdCents = ceilCents(cents.get(workspaceId) ?? 0)
		}
	}
	return out
}

export type MaskinPlan = 'trial' | PaidPlan

interface PlanCapContext {
	plan: MaskinPlan
	/** USD cents. */
	used: number
	/** USD cents. */
	cap: number
	/**
	 * Unix MILLISECONDS, not seconds. Stripe stores `current_period_end` in
	 * seconds, but `checkPlanCap` converts it (and `effectivePeriodEnd` derives
	 * its fallback in ms) before building this context, so consumers must use
	 * the value as-is. Null when Stripe has written no period at all yet.
	 */
	periodEnd: number | null
}

/**
 * Surfaces as HTTP 402 with `{ code: 'PLAN_CAP_EXCEEDED', plan, used, cap,
 * period_end }`. `used`/`cap` are USD cents (dollar cost, not token counts —
 * see `getWorkspacePlanUsdCentsUsage`). The frontend (Task dcfe3afe) reads
 * `period_end` to render a reset ETA and a typed upgrade CTA.
 */
export class PlanCapExceededError extends Error {
	readonly plan: MaskinPlan
	readonly used: number
	readonly cap: number
	/** Unix MILLISECONDS (already converted from Stripe's seconds), or null. */
	readonly periodEnd: number | null

	constructor(ctx: PlanCapContext) {
		super(
			ctx.plan === 'trial'
				? 'Your free usage is used up. Upgrade your plan or buy a top-up to keep going.'
				: 'Your included usage is used up. Upgrade your plan or buy a top-up to keep going.',
		)
		this.name = 'PlanCapExceededError'
		this.plan = ctx.plan
		this.used = ctx.used
		this.cap = ctx.cap
		this.periodEnd = ctx.periodEnd
	}
}

/** How long a paused automation waits before it asks again while a workspace has no card yet. */
const TRIAL_NOT_STARTED_RETRY_MS = 5 * 60_000

/**
 * A workspace that signed up through the card step has not put a card down, so nothing runs
 * (bet "A card to start a trial", task T2). Surfaces as HTTP 402 with
 * `{ code: 'TRIAL_NOT_STARTED' }`, and the client offers "Add card".
 *
 * It extends PlanCapExceededError on purpose: every place that already treats a plan cap as the
 * workspace working as designed (not a Sentry error, automations paused rather than failed)
 * treats this the same way. `used` and `cap` are 0, and `periodEnd` is a few minutes out so a
 * paused automation asks again soon after the card is down instead of waiting out an hour.
 */
export class TrialNotStartedError extends PlanCapExceededError {
	constructor() {
		super({ plan: 'trial', used: 0, cap: 0, periodEnd: Date.now() + TRIAL_NOT_STARTED_RETRY_MS })
		this.name = 'TrialNotStartedError'
		this.message = 'Your trial has not started. Add a card to begin your 14 days.'
	}
}

/**
 * Returns the configured cap (USD cents) for a maskin_plan workspace.
 *
 * Falls back to the plan's documented default when Stripe hasn't written
 * `hard_cap_usd_cents` yet (delayed webhook, partial state after a webhook
 * failure). This previously returned `null` — no cap at all — for pro/team in
 * that window, so a paid workspace whose webhook was late could spend without
 * bound on Maskin's OpenRouter account. Failing *closed* onto the plan's own
 * published cap is the safe default: the customer keeps exactly the usage
 * they paid for, and `routes/billing.ts` already showed them that same number
 * via the shared resolver.
 */
function effectivePlanCap(plan: MaskinPlan, hardCapCents: number | undefined): number | null {
	if (typeof hardCapCents === 'number' && hardCapCents >= 0) return hardCapCents
	return resolvePlanCapCents(plan)
}

export function getWorkspacePlanCap(wsSettings: WorkspaceSettings): number | null {
	const billing = wsSettings.billing
	const plan = (billing?.plan ?? 'trial') as MaskinPlan | 'enterprise'
	if (!MASKIN_PLAN_ROUTED_PLANS.has(plan)) return null
	return effectivePlanCap(plan as MaskinPlan, billing?.hard_cap_usd_cents ?? undefined)
}

/**
 * Where plan usage starts counting. The Free plan (stored as `trial`) has a ONE-TIME
 * budget, so it counts everything the workspace ever used: undefined means all-time,
 * and nothing resets it on the 1st or at any period boundary. Paid plans count from
 * the start of their billing period.
 */
export function usageWindowStartMs(
	plan: string,
	periodStartMs: number | undefined,
): number | undefined {
	return plan === 'trial' ? undefined : periodStartMs
}

export function effectivePeriodEnd(
	periodStartMs: number | undefined,
	periodEndMs: number | undefined,
): number | null {
	if (typeof periodEndMs === 'number') return periodEndMs
	if (typeof periodStartMs === 'number') return periodStartMs + DEFAULT_PERIOD_LENGTH_MS
	return null
}

/** Spendable prepaid credit balance in cents, clamped to ≥0 defensively (writes are clamped too — see `lib/credit-billing.ts`). */
export function creditBalanceCents(billing: WorkspaceSettings['billing']): number {
	const raw = billing?.credit_balance_cents
	return typeof raw === 'number' && raw > 0 ? Math.floor(raw) : 0
}

/**
 * True once a workspace over its plan cap may keep running by drawing down
 * its prepaid credit balance instead of being hard-blocked.
 *
 * Any maskin-plan-routed workspace qualifies, trial included: a balance only
 * exists because somebody paid for it, and `routes/stripe-webhook.ts` credits
 * a completed top-up unconditionally ("eligibility gates *spending* the
 * balance later, not receiving money already paid for"). Refusing to spend a
 * balance the workspace was allowed to buy is money taken for nothing, so the
 * buy gate in `routes/billing.ts` and this spend gate must agree — they are
 * deliberately the same predicate modulo the balance>0 check.
 *
 * `past_due`/`canceled` still hard-block, and that rationale is unchanged: a
 * workspace that can't be billed for its base plan shouldn't draw down a
 * balance either. `incomplete` is allowed because it is the state a fresh
 * billing block is written in, which every trial workspace sits in.
 *
 * `stripe_customer_id` is deliberately NOT required. It used to stand in for
 * "has a card on file", but the credit-top-up webhook path never wrote one,
 * so it excluded exactly the workspaces that had just paid.
 */
export function canUseCreditBalance(
	/** No longer consulted — every maskin-plan tier may spend a balance it was
	 *  allowed to buy. Kept in the signature so the three call sites (and the
	 *  session-manager pre-flight) don't all have to change shape for a gate
	 *  that may well take the plan into account again. */
	_plan: MaskinPlan,
	billing: WorkspaceSettings['billing'],
): boolean {
	if (billing?.status === 'past_due' || billing?.status === 'canceled') return false
	return creditBalanceCents(billing) > 0
}

/**
 * Pre-flight check on the maskin_plan route. Called from `createSession` so the
 * HTTP caller gets a 402 *before* a session row is created (the v1 contract
 * with the over-cap banner). Also invoked at route-resolution time as
 * defense-in-depth against background calls that skipped the pre-check.
 *
 * No-op when the workspace is not on a maskin-plan-routed plan or when no cap
 * applies (e.g., paid plan pre-Stripe). Throws `PlanCapExceededError` when the
 * cap is exceeded and no prepaid credit balance is available for this
 * workspace (`canUseCreditBalance`) — otherwise lets the caller through;
 * the balance is actually debited separately at session-completion time
 * (`lib/credit-billing.ts`).
 */
export async function checkPlanCap(params: {
	db: Database
	workspaceId: string
	wsSettings: WorkspaceSettings
	/**
	 * The workspace's enterprise status, which is exempt from the cap. Passed
	 * in rather than re-derived: `isEnterprise()` needs the workspace row, and
	 * both callers (`resolveLlmRoute`, `SessionManager.createSession`'s
	 * pre-flight) have already loaded it. Re-reading here would put a second
	 * lookup on the session-dispatch path and let the two disagree.
	 */
	enterprise: boolean
	/**
	 * True when a person started this (a chat turn, a manual run, a request they made). Only then
	 * may the plan-used-up mail go out; a background run refused again every hour never mails.
	 */
	personStarted?: boolean
}): Promise<void> {
	const billing = params.wsSettings.billing
	const plan = (billing?.plan ?? 'trial') as MaskinPlan | 'enterprise'
	if (!MASKIN_PLAN_ROUTED_PLANS.has(plan)) return
	if (params.enterprise) return

	// Signed up through the card step and no card yet: nothing runs until the trial has started.
	if (plan === 'trial' && billing?.trial_state === 'awaiting_card') {
		throw new TrialNotStartedError()
	}

	const maskinPlan = plan as MaskinPlan
	const cap = effectivePlanCap(maskinPlan, billing?.hard_cap_usd_cents ?? undefined)
	if (cap === null) return

	// billing.period_start / period_end are Unix SECONDS (Stripe writes them
	// straight from current_period_start/end). Convert to ms before passing to
	// getWorkspacePlanUsdCentsUsage (which feeds new Date()) and effectivePeriodEnd.
	const periodStartMs = usageWindowStartMs(
		plan,
		typeof billing?.period_start === 'number' ? billing.period_start * 1000 : undefined,
	)
	const explicitPeriodEndMs =
		typeof billing?.period_end === 'number' ? billing.period_end * 1000 : undefined

	const used = await getWorkspacePlanUsdCentsUsage(params.db, params.workspaceId, periodStartMs)

	// The trial's 14 day clock: the clock and the 50 kr budget each stop the workspace, whichever
	// ends first. Use the explicit period_end only (a trial with no end date has no clock, and the
	// derived fallback is for a paid period, not a trial). A paid top-up keeps it running, the same
	// carve-out the budget check makes: the clock is ours, the credits are the customer's.
	if (
		plan === 'trial' &&
		billing?.trial_state === 'started' &&
		explicitPeriodEndMs !== undefined &&
		explicitPeriodEndMs <= Date.now()
	) {
		if (canUseCreditBalance(maskinPlan, billing)) return
		void trackPlanLimitReached({
			workspaceId: params.workspaceId,
			plan: maskinPlan,
			periodEnd: explicitPeriodEndMs,
			usedCents: used,
			capCents: cap,
			readTokens: () => getWorkspacePlanTokenUsage(params.db, params.workspaceId, periodStartMs),
		})
		void notifyPlanLimitReached({
			db: params.db,
			workspaceId: params.workspaceId,
			plan: maskinPlan,
			periodEnd: explicitPeriodEndMs,
		})
		const ended = new PlanCapExceededError({
			plan: maskinPlan,
			used,
			cap,
			periodEnd: explicitPeriodEndMs,
		})
		ended.message = 'Your 14-day trial has ended. Pick a plan or buy a top-up to keep using Maskin.'
		throw ended
	}

	if (used < cap) return
	if (canUseCreditBalance(maskinPlan, billing)) return

	const periodEnd = effectivePeriodEnd(periodStartMs, explicitPeriodEndMs)
	void trackPlanLimitReached({
		workspaceId: params.workspaceId,
		plan: maskinPlan,
		periodEnd,
		usedCents: used,
		capCents: cap,
		readTokens: () => getWorkspacePlanTokenUsage(params.db, params.workspaceId, periodStartMs),
	})
	void notifyPlanLimitReached({
		db: params.db,
		workspaceId: params.workspaceId,
		plan: maskinPlan,
		periodEnd,
		personStarted: params.personStarted === true,
	})
	throw new PlanCapExceededError({
		plan: maskinPlan,
		used,
		cap,
		periodEnd,
	})
}

/**
 * Validates a workspace's custom_llm config. Returns the env vars to inject,
 * or null if the config is incomplete (which the caller treats as "skip,
 * fall through to the next route").
 *
 * Required: enabled=true + base_url + api_key + model. small_fast_model is
 * optional and falls back to model.
 *
 * `toolLoader` sends MCP tools to the model by name only (see
 * FLAGS.CUSTOM_LLM_TOOL_LOADER). The caller reads the flag for the workspace;
 * false leaves the env exactly as it was.
 */
function buildCustomLlmEnv(
	custom: WorkspaceSettings['custom_llm'],
	toolLoader = false,
): Record<string, string> | null {
	if (!custom?.enabled) return null
	const baseUrl = custom.base_url?.trim()
	const storedKey = custom.api_key?.trim()
	const model = custom.model?.trim()
	if (!baseUrl || !storedKey || !model) return null
	// Opened only once the config is complete, so a workspace that is not using
	// this route never needs the encryption key. Throws SecretUnreadableError.
	const apiKey = openSecret(storedKey, 'custom_llm.api_key').trim()
	const smallModel = custom.small_fast_model?.trim() || model
	const env: Record<string, string> = {
		ANTHROPIC_BASE_URL: baseUrl,
		ANTHROPIC_AUTH_TOKEN: apiKey,
		// Force-clear ANTHROPIC_API_KEY so Claude Code uses ANTHROPIC_AUTH_TOKEN's
		// bearer-token path instead of x-api-key (Morph guide caveat).
		ANTHROPIC_API_KEY: '',
		// A model with a known 1M window gets the CLI's "[1m]" marker, or the CLI
		// assumes 200k for it (see withContextWindow).
		ANTHROPIC_MODEL: withContextWindow(model),
		ANTHROPIC_SMALL_FAST_MODEL: smallModel,
	}
	if (toolLoader) env.MASKIN_TOOL_LOADER = '1'
	return env
}

/** A laptop model a session named, and who named it. */
interface NamedDeviceModel {
	entry: CatalogModel
	source: ModelSource
}

/**
 * The laptop model this session names, or undefined. Same order as every other model choice:
 * the model a resumed session started on, then the session start or trigger, then the agent's own
 * setting. A session that names none (or a Claude model) never goes near the laptop.
 */
export function findNamedDeviceModel(
	pinned: PinnedModel | null | undefined,
	requested: RequestedModel | null | undefined,
	agentModel: string | null | undefined,
): NamedDeviceModel | undefined {
	const candidates: { id: string | null | undefined; source: ModelSource }[] = [
		{ id: pinned?.model, source: pinned?.source ?? 'agent' },
		{ id: requested?.model, source: requested?.source ?? 'session' },
		{ id: agentModel, source: 'agent' },
	]
	// The first model named decides. A resumed session pinned to Claude stays on Claude.
	const first = candidates.find((c) => c.id?.trim())
	const entry = deviceModel(first?.id?.trim())
	return first && entry ? { entry, source: first.source } : undefined
}

async function resolveDeviceRoute(params: {
	namedDevice: NamedDeviceModel
	actorId: string
	wsSettings: WorkspaceSettings
	holdsSendOrCredential: boolean
	probe: (baseUrl: string, apiKey: string) => Promise<boolean>
}): Promise<LlmRoutingResult> {
	const { namedDevice, actorId, wsSettings } = params
	const custom = wsSettings.custom_llm
	const baseUrl = custom?.base_url?.trim()
	const storedKey = custom?.api_key?.trim()
	if (!custom?.enabled || !baseUrl || !storedKey || !custom.device?.only_when_named) {
		throw new DeviceRouteRefusedError(
			'device_not_set_up',
			`Session named ${namedDevice.entry.id} but the workspace custom endpoint is not complete or not set to serve only sessions that ask by name`,
		)
	}
	// The allow list is checked before anything is read or sent to the laptop.
	if (!onDeviceAllowList(custom.device, actorId)) {
		throw new DeviceRouteRefusedError(
			'device_not_allowed',
			`Agent ${actorId} is not on the laptop allow list`,
		)
	}
	if (params.holdsSendOrCredential) {
		throw new DeviceRouteRefusedError(
			'device_not_allowed',
			`Agent ${actorId} holds a send-capable integration or a saved credential`,
		)
	}
	const apiKey = openSecret(storedKey, 'custom_llm.api_key').trim()
	if (!(await params.probe(baseUrl, apiKey))) {
		throw new DeviceRouteRefusedError(
			'device_unreachable',
			`No answer from the laptop endpoint within ${DEVICE_REACHABILITY_TIMEOUT_MS} ms`,
		)
	}
	const { entry } = namedDevice
	const env: Record<string, string> = {
		ANTHROPIC_BASE_URL: baseUrl,
		ANTHROPIC_AUTH_TOKEN: apiKey,
		ANTHROPIC_API_KEY: '',
		ANTHROPIC_MODEL: withContextWindow(entry.id),
		ANTHROPIC_SMALL_FAST_MODEL: entry.smallFastModel,
		// Claude Code turns its own tool search off behind a non-Anthropic address and a 64k window
		// cannot hold the whole tool list, so device sessions always use the on-demand loader.
		MASKIN_TOOL_LOADER: '1',
		// A short list stays visible with its full definition, so a small model never has to
		// load the tool it needs for the simplest job: a reply.
		MASKIN_TOOL_PIN: DEVICE_PINNED_TOOLS.join(','),
		// The proxy that carries the loader also ends a session whose laptop is gone, and counts
		// fake tool calls and repeated calls (docker/agent-base/strip-images-proxy.js).
		MASKIN_DEVICE_ROUTE: '1',
		MASKIN_DEVICE_SILENCE_MS: String(DEVICE_SILENCE_LIMIT_MS),
		MASKIN_DEVICE_REPEAT_LIMIT: String(DEVICE_REPEATED_CALL_LIMIT),
		// A model nobody has shown can read images gets a note in place of each one.
		MASKIN_STRIP_IMAGES: '1',
		// Claude Code's own limits are lifted above the proxy's silence limit, so a slow local
		// reply is judged by the proxy and never cut by the CLI first.
		API_TIMEOUT_MS: '600000',
		CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS: '600000',
	}
	// Claude Code compacts at the window it is told. Without it, it assumes 200k for a model id it
	// does not know, far above the 64k the laptop server holds. CLAUDE_CODE_MAX_CONTEXT_TOKENS is
	// the setting that does it (tried against Claude Code 2.1.322: with 65536 a conversation
	// reporting 70k tokens is compacted, one reporting 30k is not). CLAUDE_CODE_AUTO_COMPACT_WINDOW
	// is not used: that version treats anything under 100k as 100k.
	if (entry.contextWindow) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(entry.contextWindow)
	if (thinkingOffFor(entry)) env.MAX_THINKING_TOKENS = '0'
	return {
		route: LLM_ROUTE_CUSTOM,
		envVars: env,
		modelName: entry.id,
		modelSource: namedDevice.source,
		location: entry.location,
	}
}

/**
 * The one route of an EU-only workspace: Claude Code in AWS Bedrock mode, pinned to EU inference
 * profiles. Everything that could send a model call elsewhere is left out of the env: no
 * ANTHROPIC_BASE_URL, no Anthropic key or token, no OAuth login. Throws, and never returns null,
 * so the caller cannot fall through to another route.
 */
function buildEuOnlyRoute(
	custom: NonNullable<WorkspaceSettings['custom_llm']>,
	agent: AgentLlmConfig,
): LlmRoutingResult {
	// An agent on another model provider would run on a route that is not EU-only.
	if (agent.provider && agent.provider !== 'anthropic') {
		throw new LlmCredentialsUnavailableError(
			`EU-only model calls are on, and this agent uses the '${agent.provider}' provider, which cannot run EU-only.`,
			false,
			{ humanMessage: euOnlyProviderMessage(agent.provider), euOnlyReason: 'provider' },
		)
	}
	const problem = euOnlyConfigProblem(custom)
	if (problem) {
		throw new LlmCredentialsUnavailableError(
			`EU-only model calls are on but ${problem}. No other route is tried.`,
			false,
			{ humanMessage: euOnlyIncompleteMessage(problem), euOnlyReason: 'incomplete_setting' },
		)
	}
	let token: string
	try {
		token = openSecret(custom.api_key as string, 'custom_llm.api_key').trim()
	} catch (err) {
		if (err instanceof SecretUnreadableError) {
			throw new LlmCredentialsUnavailableError(
				`The saved ${err.field} for this workspace cannot be decrypted (the encryption key is missing or has changed). Enter the token again to replace it. EU-only is on, so no other route is tried.`,
				false,
				{
					storedKeyUnreadable: true,
					humanMessage: EU_ONLY_UNREADABLE_MESSAGE,
					euOnlyReason: 'unreadable_token',
				},
			)
		}
		throw err
	}
	const model = (custom.model as string).trim()
	const smallModel = custom.small_fast_model?.trim() || model
	const envVars: Record<string, string> = {
		CLAUDE_CODE_USE_BEDROCK: '1',
		AWS_REGION: euOnlyRegion(custom),
		AWS_BEARER_TOKEN_BEDROCK: token,
		// Claude Code adds the geography prefix itself in eu-* regions; this makes it explicit.
		ANTHROPIC_BEDROCK_REGION_PREFIX: 'eu',
		ANTHROPIC_MODEL: model,
		ANTHROPIC_SMALL_FAST_MODEL: smallModel,
		// Subagents and aliases (opus, sonnet, haiku) resolve to the pinned EU profiles only.
		ANTHROPIC_DEFAULT_OPUS_MODEL: model,
		ANTHROPIC_DEFAULT_SONNET_MODEL: model,
		ANTHROPIC_DEFAULT_HAIKU_MODEL: smallModel,
		// No update checks, telemetry or error reports to Anthropic hosts.
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
	}
	return {
		route: LLM_ROUTE_BEDROCK_EU,
		envVars,
		modelName: model,
		modelSource: 'workspace',
	}
}

interface ResolvedModel {
	model: string
	source: ModelSource
	/** The catalog entry whose settings (small model, effort, ...) the route env is built from. */
	entry: CatalogModel
}

function requireTierEntry(route: 'subscription' | 'openrouter'): CatalogModel {
	const entry = tierModel(DEFAULT_MODEL_TIER, route)
	if (!entry) throw new Error(`model catalog has no ${DEFAULT_MODEL_TIER} entry for ${route}`)
	return entry
}

/**
 * The model for a session on the Claude-subscription route. Order: the model
 * the session already started on (a resume never changes model), the model the
 * session start or trigger asked for, the agent's own catalog model, then the
 * Standard tier. A value the route cannot run (stale, or a model of another
 * route) is not obeyed and not hidden: the next in order is used, `source`
 * names the one that actually ran, and a warning names the value. update_actor
 * and the trigger save refuse such values for new settings.
 */
function resolveSubscriptionModel(
	agentModel: string | null | undefined,
	pinned: PinnedModel | null | undefined,
	requested?: RequestedModel | null,
): ResolvedModel {
	const usable = (id: string | null | undefined) => {
		const entry = getCatalogModel(id)
		return entry?.route === 'subscription' ? entry : undefined
	}
	const pinnedEntry = usable(pinned?.model)
	if (pinned && pinnedEntry)
		return { model: pinnedEntry.id, source: pinned.source, entry: pinnedEntry }
	const requestedEntry = usable(requested?.model)
	if (requested && requestedEntry)
		return { model: requestedEntry.id, source: requested.source, entry: requestedEntry }
	if (requested) {
		logger.warn(
			'Requested model cannot run on the Claude subscription route; using the agent setting',
			{ requestedModel: requested.model, requestedBy: requested.source },
		)
	}
	const agentEntry = usable(agentModel)
	if (agentEntry) return { model: agentEntry.id, source: 'agent', entry: agentEntry }
	if (agentModel) {
		logger.warn('Agent model cannot run on the Claude subscription route; using the tier default', {
			agentModel,
		})
	}
	const entry = requireTierEntry('subscription')
	return { model: entry.id, source: 'tier', entry }
}

/**
 * The model for a session on the Maskin-funded route. Same order as the
 * subscription route; the tier default is the operator-configured
 * MASKIN_FALLBACK_MODEL, which keeps the profile of the Standard funded entry
 * when it is not in the catalog itself.
 */
function resolveFundedModel(
	agentModel: string | null | undefined,
	pinned: PinnedModel | null | undefined,
	fallback: FallbackConfig,
	requested?: RequestedModel | null,
): ResolvedModel {
	const defaultModel = fallback.model ?? FUNDED_DEFAULT_MODEL
	const defaultEntry = requireTierEntry('openrouter')
	const entryFor = (id: string | null | undefined): CatalogModel | undefined => {
		const entry = getCatalogModel(id)
		if (entry?.route === 'openrouter') return entry
		return id && id === defaultModel ? defaultEntry : undefined
	}
	const pinnedEntry = entryFor(pinned?.model)
	if (pinned && pinnedEntry)
		return { model: pinned.model, source: pinned.source, entry: pinnedEntry }
	const requestedEntry = entryFor(requested?.model)
	if (requested && requestedEntry)
		return { model: requested.model, source: requested.source, entry: requestedEntry }
	if (requested) {
		logger.warn('Requested model cannot run on the Maskin-funded route; using the agent setting', {
			requestedModel: requested.model,
			requestedBy: requested.source,
		})
	}
	const agentEntry = entryFor(agentModel)
	if (agentModel && agentEntry) return { model: agentModel, source: 'agent', entry: agentEntry }
	if (agentModel) {
		logger.warn('Agent model cannot run on the Maskin-funded route; using the tier default', {
			agentModel,
		})
	}
	return { model: defaultModel, source: 'tier', entry: defaultEntry }
}

/**
 * Builds the env vars for the Maskin-funded OpenRouter route. Returns null
 * when the workspace is not on a maskin-plan-routed plan or the operator
 * hasn't configured the OR key. The main model, the small fast model and the
 * effort are all set from the one resolved catalog entry, so a session never
 * mixes models.
 */
function buildMaskinPlanEnv(
	billing: WorkspaceSettings['billing'],
	fallback: FallbackConfig,
	enterprise: boolean,
	request: {
		agentModel: string | null | undefined
		pinned: PinnedModel | null | undefined
		requested?: RequestedModel | null
	},
): { env: Record<string, string>; resolved: ResolvedModel } | null {
	// Enterprise is never Maskin-funded, whatever the stored plan says. The plan
	// alone is not a safe gate: `plan: 'enterprise'` is only written once a BYO
	// credential is connected (`billingAfterByoTransition`), and an absent
	// billing block defaults to 'trial' — so an entitled workspace whose BYO
	// credential is missing, expired or broken would otherwise land here and
	// spend Maskin's OpenRouter key. It gets no credentials instead, which
	// surfaces as a real error rather than a silent billing leak.
	if (enterprise) return null
	if (!isMaskinPlanRouted(billing)) return null
	if (!fallback.apiKey) return null
	const resolved = resolveFundedModel(
		request.agentModel,
		request.pinned,
		fallback,
		request.requested,
	)
	const { model, entry } = resolved
	const smallModel =
		model === (fallback.model ?? FUNDED_DEFAULT_MODEL)
			? (fallback.smallModel ?? model)
			: entry.smallFastModel
	const env: Record<string, string> = {
		ANTHROPIC_BASE_URL: fallback.baseUrl ?? 'https://openrouter.ai/api',
		ANTHROPIC_AUTH_TOKEN: fallback.apiKey,
		ANTHROPIC_API_KEY: '',
		ANTHROPIC_MODEL: withContextWindow(model),
		ANTHROPIC_SMALL_FAST_MODEL: smallModel,
		// The CLI's WebSearch is a server-side Anthropic tool that OpenRouter
		// does not run: the call dies with "search was cut off" and the turn ends
		// with no visible output. Without it the model uses WebFetch or the browser.
		MASKIN_DISABLE_WEB_SEARCH: '1',
	}
	// Effort and thinking are tuned per model (see the DeepSeek entry in
	// model-catalog.ts): an entry that sets neither leaves the CLI default.
	const effort = effortFor(entry)
	if (effort) env.MASKIN_CLAUDE_EFFORT = effort
	if (thinkingOffFor(entry)) env.MAX_THINKING_TOKENS = '0'
	// Decided on the main model only: the small-fast model can differ, and the
	// proxy strips for the whole session either way. MASKIN_TEXT_ONLY_MODELS wins
	// when set; otherwise the model's profile says.
	const stripImages = fallback.textOnlyModels
		? fallback.textOnlyModels.some((pattern) => model.toLowerCase().includes(pattern))
		: profileForModelId(model)?.textOnly === true
	if (stripImages) {
		env.MASKIN_STRIP_IMAGES = '1'
	}
	// The Claude CLI builds its own request body, so the agent-container proxy
	// injects these into each /v1/messages call (strip-images-proxy.js). Only
	// routing (allow and block lists) goes here: zdr stays chat-only, as it was
	// before. The allow list is the hosts measured for the default model; a model
	// whose entry does not opt in is not pinned to them, or OpenRouter would
	// answer "no endpoints found". An entry with its own host list (providerOnly)
	// is pinned to that list alone, whatever MASKIN_FALLBACK_PROVIDER_ONLY says.
	const onlyProviders = entry.providerOnly
		? [...entry.providerOnly]
		: entry.providerAllowList
			? fallback.onlyProviders
			: []
	const { only, ignore } = buildProviderPrefs({ ...fallback, zdr: false, onlyProviders }) ?? {}
	if (only || ignore) {
		env.MASKIN_PROVIDER_PREFS = JSON.stringify({ ...(only && { only }), ...(ignore && { ignore }) })
	}
	// The same proxy cancels and retries a request whose first token is slow.
	if (fallback.ttftTimeoutMs && fallback.ttftTimeoutMs > 0) {
		env.MASKIN_TTFT_TIMEOUT_MS = String(fallback.ttftTimeoutMs)
	}
	// And sends MCP tools by name, with a load_tool tool, instead of every definition.
	if (fallback.toolLoader) env.MASKIN_TOOL_LOADER = '1'
	// And repairs bad tool arguments in the reply, for a model whose profile asks for it.
	if (entry.profile?.repair.enabled) {
		env.MASKIN_TOOL_REPAIR = '1'
		env.MASKIN_TOOL_REPAIR_RETRIES = String(entry.profile.repair.maxRetriesPerCall)
	}
	return { env, resolved }
}

/**
 * Resolves which LLM the session should use, in priority order:
 *
 *   1. Agent-level api_key (caller-injected override)
 *   2. Workspace Claude OAuth (Pro/Max/Teams subscription)
 *   3. Workspace custom_llm (BYO endpoint — OpenRouter, Ollama, vLLM, …)
 *   4. Workspace anthropic api_key (`settings.llm_keys.anthropic`)
 *   5. Maskin plan (pro/team/trial) — Maskin's funded OR account, counts against cap
 *
 * BYO credentials (1-4) always take precedence over the Maskin-funded route so
 * a connected Claude subscription or custom endpoint is never bypassed and never
 * counts against the workspace's token cap. Returns null when no credentials are
 * available (session fails to start rather than silently consuming Maskin tokens).
 *
 * Routes 1 (anthropic branch only), 2, 3, and 4 are all BYO credentials and are
 * only reachable when `enterprise` is true — every workspace defaults to the
 * Maskin plan, and only ops-flagged exception workspaces may bring their own
 * Claude subscription / endpoint / key. See PR #970.
 *
 * Returns null if the agent uses a non-anthropic provider (e.g. OpenAI native);
 * caller continues to handle OPENAI_API_KEY injection itself (also gated on
 * `enterprise` — see session-manager.ts).
 *
 * `agent.model`, when set, is forwarded as ANTHROPIC_MODEL on routes #1 and #4
 * (the routes that don't already carry an explicit model of their own). When it
 * is unset they get CLAUDE_SUBSCRIPTION_MODEL instead: the Claude CLI's own
 * default is not Sonnet, and an API key bills per token. Routes #2 (Claude
 * subscription) and #5 (Maskin-funded) obey a catalog model on their route kind
 * (model-catalog.ts) and otherwise run the Standard tier; the main model, the
 * small fast model and the effort are set together from that one entry. Route #3
 * sources its model from workspace config and is left as-is.
 *
 * Every route reports the model it will run on `modelName` and where it came
 * from on `modelSource`, for `sessions.model_name` and the PostHog events.
 */
/**
 * Is a Claude OAuth slot configured at all — i.e. does the slot that
 * `resolveClaudeCredentialsWithFailover` would actually read hold data?
 *
 * Existence only, never liveness. The flag branch mirrors that function
 * (claude-failover.ts): with failover ON the active slot is what counts, with
 * it OFF `active_slot` is ignored and `primary` is read directly, so that
 * turning the flag off as a kill-switch routes back to primary. Both the
 * pre-flight and the post-hoc "the OAuth route produced nothing" check below
 * go through here so the two can't drift apart.
 */
export function hasConfiguredOAuthSlot(claudeOauth: unknown, env?: NodeJS.ProcessEnv): boolean {
	return isClaudeFailoverEnabled(env)
		? Boolean(resolveActiveSlot(claudeOauth))
		: Boolean(readSlots(claudeOauth).primary)
}

export async function resolveLlmRoute(params: {
	db: Database
	workspaceId: string
	actorId: string
	wsSettings: WorkspaceSettings
	agent: AgentLlmConfig
	/** Workspace entitlement to BYO LLM credentials. Defaults false. */
	enterprise: boolean
	/** A person started the session; passed to checkPlanCap for the plan-used-up mail. */
	personStarted?: boolean
	/**
	 * The model a resumed session started on. When it is still runnable on the
	 * route that resolves, it wins over the agent's current setting, so editing
	 * an agent never switches the model of a session already under way.
	 */
	pinned?: PinnedModel | null
	/**
	 * A model asked for by the trigger that fired or by the session start. Comes after `pinned`
	 * and before the agent's setting, so the order lives here and nowhere else: resumed, session
	 * start, trigger, agent, tier. Routes that run a model as typed (the agent's own key, the
	 * workspace Anthropic key) use it in place of the agent's model; the custom endpoint keeps
	 * the model from workspace config, and says so with source 'workspace'.
	 */
	requested?: RequestedModel | null
	/**
	 * Overrides the default `probeClaudeSubscription` probe used by the
	 * failover path. Only tests
	 * need to pass this — production callers can omit it and
	 * `resolveClaudeCredentialsWithFailover` falls back to the real
	 * Anthropic Messages API probe.
	 */
	claudeProbe?: SubscriptionProbe
	/**
	 * Overrides `process.env` when reading the failover flag. Tests only —
	 * production callers omit it.
	 */
	env?: NodeJS.ProcessEnv
	/**
	 * A retry of a run that died on a Claude limit. When the subscription route yields nothing it
	 * throws instead of falling through to the custom endpoint, the workspace API key or the
	 * funded plan: waiting for the reset is the point of the retry, and a key that was never
	 * the run's route may have no credit. Has no effect when no subscription is connected.
	 */
	subscriptionOnly?: boolean
	/**
	 * Whether the agent holds a send-capable integration or a saved credential (see
	 * agentHoldsSendOrCredential). Read only when the session names a laptop model. Left out, it
	 * counts as true: a caller that did not look refuses the laptop route, it never allows it.
	 */
	agentHoldsSendOrCredential?: boolean
	/** Overrides the laptop reachability check. Tests only. */
	deviceProbe?: (baseUrl: string, apiKey: string) => Promise<boolean>
}): Promise<LlmRoutingResult | null> {
	const {
		db,
		workspaceId,
		actorId,
		wsSettings,
		agent,
		enterprise,
		claudeProbe,
		pinned,
		requested,
	} = params
	// EU-only is a closed mode, checked before every other route (the agent's own key included) and
	// whatever the entitlement says: it can only be saved by an entitled workspace, and falling
	// through to a Maskin-funded or Anthropic route would break the promise it makes.
	if (isEuOnlyLlm(wsSettings)) {
		try {
			return buildEuOnlyRoute(
				wsSettings.custom_llm as NonNullable<typeof wsSettings.custom_llm>,
				agent,
			)
		} catch (err) {
			if (err instanceof LlmCredentialsUnavailableError && err.euOnlyReason) {
				trackEuOnlyCallRefused({ workspaceId, surface: 'agent_start', reason: err.euOnlyReason })
			}
			throw err
		}
	}

	// The model the as-typed routes (agent key, workspace key) will send, and who chose it.
	const typedModel = requested?.model || agent.model
	const typedModelSource: ModelSource = requested?.model
		? requested.source
		: agent.model
			? 'agent'
			: 'tier'

	/** Set when route #2 failed; folded into the error when nothing else resolves. */
	let oauthFailure: string | null = null
	/**
	 * Whether that failure is worth retrying. A workspace whose subscription is
	 * revoked fails identically on every attempt; one whose token endpoint timed
	 * out may well succeed on the next. The dispatcher keys its
	 * permanent-vs-transient decision off this, so defaulting it wrong either
	 * strands a recoverable session or burns five retries on a dead one.
	 */
	let oauthFailureTransient = false
	/** What the resolver reported when a configured slot yielded nothing usable. */
	const unusableRef: { current: UnusableCredentialInfo | null } = { current: null }

	/** Set when route #4's key was left out because it is marked out of credit. */
	let apiKeyOutOfCredit = false

	// 1. Agent-level override — only handled here for anthropic; non-anthropic
	//    providers fall through to caller (matches existing behavior). The
	//    anthropic branch is a BYO credential, so it's gated like routes 2-4.
	if (agent.apiKey) {
		if (agent.provider === 'anthropic') {
			if (enterprise) {
				const envVars: Record<string, string> = {
					ANTHROPIC_API_KEY: agent.apiKey,
					ANTHROPIC_MODEL: typedModel || CLAUDE_SUBSCRIPTION_MODEL,
				}
				return {
					route: LLM_ROUTE_AGENT,
					envVars,
					modelName: envVars.ANTHROPIC_MODEL,
					modelSource: typedModelSource,
				}
			}
		} else {
			// caller (session-manager) handles OPENAI_API_KEY etc.
			return null
		}
	}

	if (enterprise) {
		// The laptop route. Ahead of the subscription, but only for a session that names a
		// laptop model; it either returns, or throws and the session fails. Never a fall through.
		const namedDevice = findNamedDeviceModel(pinned, requested, agent.model)
		if (namedDevice) {
			return resolveDeviceRoute({
				namedDevice,
				actorId,
				wsSettings,
				holdsSendOrCredential: params.agentHoldsSendOrCredential ?? true,
				probe: params.deviceProbe ?? probeDeviceEndpoint,
			})
		}

		// 2. Claude OAuth subscription — checked first among BYO routes so a
		//    connected Pro/Max subscription is always preferred over custom endpoints
		//    and never consumes maskin plan tokens. Primary→backup failover kicks in
		//    unless MASKIN_CLAUDE_FAILOVER_ENABLED=false disables it — the flag
		//    defaults to on and is a runtime kill-switch, not an opt-in.
		try {
			// On (only when the env is the literal "true"): the platform refreshes at
			// launch with a session-sized buffer and the container never sees the
			// refresh token. Off (default): today's behaviour exactly (10 minute
			// buffer, refresh token in the env).
			const platformRefresh = isClaudePlatformRefreshEnabled(params.env)
			const oauthResult = await resolveClaudeCredentialsWithFailover({
				db,
				workspaceId,
				actorId,
				probe: claudeProbe,
				env: params.env,
				bufferMs: platformRefresh ? { launchMs: readClaudeLaunchBufferMs(params.env) } : undefined,
				onUnusable: (info) => {
					unusableRef.current = info
				},
			})
			if (oauthResult) {
				const envVars: Record<string, string> = {
					CLAUDE_OAUTH_ACCESS_TOKEN: oauthResult.tokens.accessToken,
					...(platformRefresh
						? {}
						: { CLAUDE_OAUTH_REFRESH_TOKEN: oauthResult.tokens.refreshToken }),
					CLAUDE_OAUTH_EXPIRES_AT: String(oauthResult.tokens.expiresAt),
				}
				if (oauthResult.tokens.scopes) {
					envVars.CLAUDE_OAUTH_SCOPES = JSON.stringify(oauthResult.tokens.scopes)
				}
				if (oauthResult.tokens.subscriptionType) {
					envVars.CLAUDE_OAUTH_SUBSCRIPTION_TYPE = oauthResult.tokens.subscriptionType
				}
				// Main model, small fast model and effort come from the one catalog
				// entry, so the session cannot mix models.
				const resolved = resolveSubscriptionModel(agent.model, pinned, requested)
				envVars.ANTHROPIC_MODEL = resolved.model
				envVars.ANTHROPIC_SMALL_FAST_MODEL = resolved.entry.smallFastModel
				const effort = effortFor(resolved.entry)
				if (effort) envVars.MASKIN_CLAUDE_EFFORT = effort
				return {
					route: LLM_ROUTE_OAUTH,
					envVars,
					modelName: resolved.model,
					modelSource: resolved.source,
					oauthSlot: oauthResult.slot,
					...(platformRefresh ? { oauthExpiresAt: oauthResult.tokens.expiresAt } : {}),
				}
			}

			// `resolveClaudeCredentialsWithFailover` reports an unusable
			// credential two ways: it throws, or it returns null (an expired
			// token behind a transient refresh failure, a probe that classified
			// as failover with no backup to fall to, a backup that failed its
			// own probe). Only the throw used to be recorded — so a workspace
			// with a connected-but-dead subscription and no other route fell
			// through this whole ladder silently and launched a container with
			// no ANTHROPIC_* env at all. That is the incident this file exists
			// to prevent, reached by its most common real-world shape.
			//
			// Guarded on a slot actually being configured: a null from a
			// workspace with no OAuth at all is simply "route not configured",
			// which is not a failure and must keep falling through.
			if (hasConfiguredOAuthSlot(wsSettings.claude_oauth, params.env)) {
				oauthFailure =
					unusableRef.current?.detail ??
					'the connected Claude subscription did not yield a usable token (expired, revoked, or failed its health check)'
				// Absent a report, assume permanent: every known null path that is
				// actually transient calls onUnusable, so a silent null is an
				// auth-class shape we would rather fail fast than retry blindly.
				oauthFailureTransient = unusableRef.current?.transient ?? false
				logger.warn('Claude OAuth route resolved to no usable token', {
					workspaceId,
					actorId,
					transient: oauthFailureTransient,
				})
			}
		} catch (err) {
			// The next route still takes over — a workspace with a custom endpoint
			// or an API key behind a dead subscription should keep working. But the
			// reason is no longer swallowed: when NO route resolves, this is the
			// only description of why, and losing it is what left session failures
			// reading as a generic "stuck in starting state".
			const message = err instanceof Error ? err.message : String(err)
			// Same guard as the null branch above: a throw from a workspace with
			// no OAuth configured at all (a DB error, a decrypt failure after a
			// key rotation) is not "your subscription is dead" and must not be
			// reported to the user as one.
			if (hasConfiguredOAuthSlot(wsSettings.claude_oauth, params.env)) {
				oauthFailure = message
				oauthFailureTransient = isTransientCredentialError(err)
			}
			logger.warn('Claude OAuth route unavailable — falling through to next route', {
				workspaceId,
				actorId,
				error: message,
			})
		}

		if (params.subscriptionOnly && oauthFailure) {
			// Limited logins come back at the reset, so say when. Anything else (revoked, unreachable)
			// is reported as the credential error it is; either way the run stays off routes 3 to 5.
			if (unusableRef.current?.reason === 'quota_exhausted') {
				throw new SubscriptionStillLimitedError(
					`Every connected Claude subscription is at its limit: ${oauthFailure}`,
					unusableRef.current.retryAt ?? null,
				)
			}
			throw new LlmCredentialsUnavailableError(
				`Not retried on another route, the run died on a Claude limit and its subscription is unusable: ${oauthFailure}`,
				oauthFailureTransient,
			)
		}

		// Routes 3 and 4 read stored secrets, which are sealed at rest. A value
		// that cannot be opened ends the lookup here: carrying on to a later
		// route would quietly run the session on credentials the workspace did
		// not choose, on a different bill.
		try {
			// 3. Workspace custom_llm. With "only when asked by name" on it serves no ordinary
			//    session (the laptop route above is its only way in), so a dry subscription
			//    never sends a session to a person's machine.
			const customEnv = customEndpointServesAllSessions(wsSettings.custom_llm)
				? buildCustomLlmEnv(
						wsSettings.custom_llm,
						isFlagEnabledForWorkspace(workspaceId, FLAGS.CUSTOM_LLM_TOOL_LOADER),
					)
				: null
			if (customEnv) {
				return {
					route: LLM_ROUTE_CUSTOM,
					envVars: customEnv,
					modelName: customEnv.ANTHROPIC_MODEL?.replace(/\[1m\]$/i, ''),
					modelSource: 'workspace',
				}
			}

			// 4. Workspace anthropic api key — left out while it is marked out of
			//    credit (see api-key-credit-mark.ts), so a key with no credit does
			//    not take every session the other routes passed over.
			const storedAnthropic = wsSettings.llm_keys?.anthropic
			if (storedAnthropic) {
				const mark = checkApiKeyCreditMark(wsSettings, storedAnthropic)
				if (mark.stale) {
					void clearStaleApiKeyCreditMark({ db, workspaceId, mark: mark.stale })
				}
				if (mark.outOfCredit) {
					apiKeyOutOfCredit = true
					logger.warn('Workspace Anthropic API key skipped: marked out of credit', {
						workspaceId,
						actorId,
					})
				} else {
					const envVars: Record<string, string> = {
						ANTHROPIC_API_KEY: openSecret(storedAnthropic, 'llm_keys.anthropic'),
						ANTHROPIC_MODEL: typedModel || CLAUDE_SUBSCRIPTION_MODEL,
					}
					return {
						route: LLM_ROUTE_API_KEY,
						envVars,
						modelName: envVars.ANTHROPIC_MODEL,
						modelSource: typedModelSource,
					}
				}
			}
		} catch (err) {
			if (err instanceof SecretUnreadableError) throw unreadableKeyError(err)
			throw err
		}
	}

	// 5. Maskin plan (pro/team/trial) — routed through Maskin's funded OR
	//    account. Only reached when no BYO credentials are present so tokens are
	//    never counted against the cap when the user has their own LLM configured.
	//    The cap check here is defense-in-depth; the pre-flight in `createSession`
	//    is what surfaces 402 to the user before a session row is created.
	const fallback = readFallbackConfig(params.env)
	const maskinPlan = buildMaskinPlanEnv(wsSettings.billing, fallback, enterprise, {
		agentModel: agent.model,
		pinned,
		requested,
	})
	if (maskinPlan) {
		await checkPlanCap({
			db,
			workspaceId,
			wsSettings,
			enterprise,
			personStarted: params.personStarted,
		})
		return {
			route: LLM_ROUTE_MASKIN_PLAN,
			envVars: maskinPlan.env,
			modelName: maskinPlan.resolved.model,
			modelSource: maskinPlan.resolved.source,
		}
	}

	if (apiKeyOutOfCredit) {
		// The key was the one route left and it has no credit. Failing here puts
		// a clear reason on the session instead of launching it into the same
		// "Credit balance is too low" on every turn.
		throw new LlmCredentialsUnavailableError(
			oauthFailure
				? `${API_KEY_OUT_OF_CREDIT_DETAIL} Claude subscription: ${oauthFailure}`
				: API_KEY_OUT_OF_CREDIT_DETAIL,
			false,
			{ apiKeyOutOfCredit: true },
		)
	}

	if (oauthFailure) {
		// Every route was tried and the only one that had credentials at all
		// failed. Returning null here would launch a container with no
		// ANTHROPIC_* env at all, which dies inside the sandbox with a message
		// no one reads. Throw so the caller can put the real reason on the
		// session row.
		throw new LlmCredentialsUnavailableError(
			`Claude subscription credentials could not be resolved and no other LLM route is configured: ${oauthFailure}`,
			oauthFailureTransient,
		)
	}

	return null
}

/**
 * No usable LLM credential could be resolved for a session. Distinct from
 * `resolveLlmRoute` returning `null` (which means "this caller handles the
 * remaining non-anthropic providers itself"): this is terminal, and carries
 * the reason the credential that *was* configured didn't work.
 *
 * Surfaces on the session row as `result.failure_reason.reason_code =
 * 'not_logged_in'` so the UI and any agent reading `get_session` see why,
 * rather than the zombie reaper's generic stall message.
 */
export class LlmCredentialsUnavailableError extends Error {
	/** Operator-facing detail, persisted as `failure_reason.verbatim_output`. */
	readonly detail: string

	/**
	 * True when the credential could not be CONFIRMED rather than shown to be
	 * dead — our own 15s timeout, a 5xx from the token endpoint. The dispatcher
	 * keeps retrying these instead of hard-failing the session, because telling
	 * a user to reconnect a subscription that was never broken is worse than a
	 * slow start, and the retry usually succeeds.
	 */
	readonly transient: boolean

	/**
	 * True when a key is saved for the workspace but cannot be read back (the
	 * encryption key is missing or changed). The fix is to enter the key again,
	 * not to connect a Claude subscription, so the user is told that.
	 */
	readonly storedKeyUnreadable: boolean

	/** Name of the workspace that has no working credentials, so the message can say which one. */
	readonly workspaceName: string | null

	/**
	 * True when the workspace has nothing configured at all (no subscription,
	 * endpoint or key), as opposed to a credential that exists but was rejected.
	 * Only this case has no retry worth making: nothing changes until someone
	 * connects a credential, so the trigger runner pauses it for longer.
	 */
	readonly noCredentialsConfigured: boolean

	/**
	 * True when the workspace's own Anthropic key was left out because it just
	 * failed with "Credit balance is too low" and nothing else could carry the
	 * session. The fix is a top-up (or a Claude subscription), not entering the
	 * key again.
	 */
	readonly apiKeyOutOfCredit: boolean

	/** A message that replaces the default one in toFailureReason. Set for EU-only failures. */
	readonly humanMessageOverride: string | null

	/** Set when EU-only model calls caused the failure: the reason category for the refusal event. */
	readonly euOnlyReason: EuOnlyRefusalReason | null

	constructor(
		detail: string,
		transient = false,
		options?: {
			storedKeyUnreadable?: boolean
			workspaceName?: string | null
			noCredentialsConfigured?: boolean
			apiKeyOutOfCredit?: boolean
			/** Replaces the generic "connect a Claude subscription" message, for failures where that advice is wrong. */
			humanMessage?: string
			/** Set when EU-only model calls caused this failure; the reason category for the refusal event. */
			euOnlyReason?: EuOnlyRefusalReason
		},
	) {
		super(detail)
		this.name = 'LlmCredentialsUnavailableError'
		this.detail = detail
		this.transient = transient
		this.storedKeyUnreadable = options?.storedKeyUnreadable ?? false
		this.workspaceName = options?.workspaceName?.trim() || null
		this.noCredentialsConfigured = options?.noCredentialsConfigured ?? false
		this.apiKeyOutOfCredit = options?.apiKeyOutOfCredit ?? false
		this.humanMessageOverride = options?.humanMessage ?? null
		this.euOnlyReason = options?.euOnlyReason ?? null
	}

	/** What the user and any agent reading `get_session` see. */
	static readonly humanMessage =
		'This session could not start because no working LLM credentials are connected for this workspace. Connect a Claude subscription in Settings → Keys, then start a new session.'

	/**
	 * Shown when we could not reach Anthropic to check. Deliberately does NOT
	 * tell the user to reconnect anything — the credential may be perfectly
	 * fine, and sending them to Settings → Keys over a network blip is the
	 * misdiagnosis this whole change exists to stop.
	 */
	static readonly transientHumanMessage =
		'This session could not start because Maskin could not reach Anthropic to verify the credentials for this workspace. This is usually temporary — try starting the session again in a few minutes.'

	/** Shown when a saved key exists but Maskin cannot read it back. */
	static readonly unreadableKeyHumanMessage =
		'This session could not start because the LLM key saved for this workspace cannot be read. Enter the key again in Settings → Keys, then start a new session.'

	toFailureReason(): SessionResultFailureReason {
		if (this.apiKeyOutOfCredit) {
			return {
				provider: 'anthropic',
				reason_code: 'credit_balance_low',
				human_message: API_KEY_OUT_OF_CREDIT_HUMAN_MESSAGE,
				http_status: null,
				reset_at: null,
				verbatim_output: this.detail,
			}
		}
		return {
			provider: 'maskin',
			reason_code: 'not_logged_in',
			human_message: this.humanMessageOverride
				? this.humanMessageOverride
				: this.storedKeyUnreadable
					? LlmCredentialsUnavailableError.unreadableKeyHumanMessage
					: this.transient
						? LlmCredentialsUnavailableError.transientHumanMessage
						: this.workspaceName
							? `This session could not start because no working LLM credentials are connected for the workspace "${this.workspaceName}". Connect a Claude subscription in that workspace's Settings → Keys, then start a new session.`
							: LlmCredentialsUnavailableError.humanMessage,
			http_status: null,
			reset_at: null,
			verbatim_output: this.detail,
		}
	}
}

/**
 * A retry of a run that died on a Claude limit found every subscription login still limited.
 * Not a credential problem: it reports the limit again, with the reset time when the probe gave
 * one, so the retry scheduler queues the run again for then instead of starting it on the API key.
 */
export class SubscriptionStillLimitedError extends LlmCredentialsUnavailableError {
	/** ISO-8601 time a login may accept requests again, or null when the probe gave none. */
	readonly resetAt: string | null

	constructor(detail: string, resetAt: string | null) {
		super(detail, false)
		this.name = 'SubscriptionStillLimitedError'
		this.resetAt = resetAt
	}

	toFailureReason(): SessionResultFailureReason {
		return {
			provider: 'anthropic',
			reason_code: 'session_limit',
			human_message:
				'Every connected Claude subscription is still at its limit, so this run was not started on another route. It starts again by itself once a subscription is available.',
			http_status: null,
			reset_at: this.resetAt,
			verbatim_output: this.detail,
		}
	}
}

/**
 * Raised when a session names the laptop model and cannot have it. The session fails with the
 * reason on the record and is never moved to another route.
 */
export class DeviceRouteRefusedError extends LlmCredentialsUnavailableError {
	readonly deviceReason: 'device_unreachable' | 'device_not_allowed' | 'device_not_set_up'

	constructor(
		reason: 'device_unreachable' | 'device_not_allowed' | 'device_not_set_up',
		detail: string,
	) {
		super(detail, false)
		this.name = 'DeviceRouteRefusedError'
		this.deviceReason = reason
	}

	toFailureReason(): SessionResultFailureReason {
		if (this.deviceReason === 'device_not_set_up') {
			return {
				provider: 'maskin',
				reason_code: 'unclassified',
				human_message:
					"This session asked for a model on a laptop, but this workspace's custom endpoint is not set up for it (it must be complete and set to serve only sessions that ask by name). The session was not started and was not moved to Claude.",
				http_status: null,
				reset_at: null,
				verbatim_output: this.detail,
			}
		}
		return deviceFailureReason(this.deviceReason, this.detail)
	}
}

/**
 * Wall-clock ceiling for the whole `resolveLlmRoute` call at session launch.
 * The 15s fetch timeout (`CLAUDE_CREDENTIAL_TIMEOUT_MS`) only covers sockets;
 * a stuck database step (pool wait, a held row lock on `workspaces`) is not
 * bounded by it. Two network calls can legitimately take 15s each on the
 * refresh + probe path, so 30s leaves a slow-but-working launch alone and still
 * fails a hung one in seconds instead of waiting for the 10 minute reaper.
 */
export const CREDENTIAL_RESOLUTION_TIMEOUT_MS = 30_000

/**
 * Credential resolution did not return in time. A subclass so every existing
 * `instanceof LlmCredentialsUnavailableError` launch-failure path (the local
 * catch in `launchContainer`, the dispatcher's permanent failure) treats it
 * the same way. Not transient on purpose: the dispatcher must fail the row now,
 * not requeue it behind the same stuck step.
 *
 * It is not a verdict on the credentials, so `toFailureReason` does not say
 * `not_logged_in` (which pauses a workspace's triggers for an hour) and does
 * not tell the user to reconnect anything.
 */
export class CredentialResolutionTimeoutError extends LlmCredentialsUnavailableError {
	readonly timeoutMs: number

	constructor(timeoutMs: number = CREDENTIAL_RESOLUTION_TIMEOUT_MS) {
		super(
			`Credential resolution (resolveLlmRoute) did not finish within ${timeoutMs}ms; the launch was failed instead of waiting for the startup reaper.`,
		)
		this.name = 'CredentialResolutionTimeoutError'
		this.timeoutMs = timeoutMs
	}

	override toFailureReason(): SessionResultFailureReason {
		return {
			provider: 'maskin',
			reason_code: 'startup_stalled',
			human_message: `This session could not start because looking up the LLM credentials for this workspace took longer than ${Math.round(this.timeoutMs / 1000)} seconds. Your credentials were not rejected. Start a new session; if it keeps happening, tell the Maskin team.`,
			http_status: null,
			reset_at: null,
			verbatim_output: this.detail,
		}
	}
}

/**
 * Race `work` against a wall-clock timer. On expiry rejects with
 * `CredentialResolutionTimeoutError`; the underlying promise cannot be
 * cancelled, so it is left to settle on its own (its late result or rejection
 * is swallowed here so it never becomes an unhandled rejection).
 */
export async function withCredentialResolutionTimeout<T>(
	work: Promise<T>,
	timeoutMs: number = CREDENTIAL_RESOLUTION_TIMEOUT_MS,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new CredentialResolutionTimeoutError(timeoutMs)), timeoutMs)
	})
	work.catch(() => {})
	try {
		return await Promise.race([work, timeout])
	} finally {
		clearTimeout(timer)
	}
}

/** Shown when the workspace's Anthropic key is the only route and it has no credit left. */
const API_KEY_OUT_OF_CREDIT_HUMAN_MESSAGE =
	"This session could not start because the workspace's Anthropic API key has run out of credit. Add credit to the key or connect a Claude subscription in Settings → Keys, then start a new session. The key is tried again after a short pause."

/** Operator detail for the same case. */
const API_KEY_OUT_OF_CREDIT_DETAIL = `The workspace Anthropic API key failed with "Credit balance is too low" in the last ${API_KEY_CREDIT_MARK_WINDOW_MS / 60_000} minutes and no other LLM route is configured, so it was left out.`

/** The terminal error for a saved key that cannot be opened. Names the field, never the value. */
export function unreadableKeyError(err: SecretUnreadableError): LlmCredentialsUnavailableError {
	return new LlmCredentialsUnavailableError(
		`The saved ${err.field} for this workspace cannot be decrypted (the encryption key is missing or has changed). Enter the key again to replace it.`,
		false,
		{ storedKeyUnreadable: true },
	)
}

/**
 * Offline pre-flight for the LLM routes, run BEFORE a session is marked
 * `starting`.
 *
 * Deliberately makes no network call: it answers "is any route even
 * configured for this workspace", not "is the credential live". That keeps it
 * cheap enough to run on every launch, and it is the check that catches the
 * failure mode where a workspace has nothing to route to — previously that
 * session went to `starting`, got no env vars, and died in the sandbox (or,
 * when credential resolution hung, never died at all).
 *
 * Liveness is still the probe's job inside `resolveLlmRoute`; that path is now
 * bounded by CLAUDE_CREDENTIAL_TIMEOUT_MS and reports through
 * `LlmCredentialsUnavailableError`.
 *
 * Returns `null` when at least one route is configured, or a description of
 * what's missing when none is. Mirrors `resolveLlmRoute`'s priority order —
 * if you add a route there, add it here.
 */
/**
 * The one user-facing sentence for "this workspace has nothing to route to".
 * Shared by every gap the pre-flight reports so the wording can't drift.
 */
const NO_CREDENTIALS_HUMAN_MESSAGE =
	'This session could not start because the workspace has no LLM credentials connected. Connect a Claude subscription in Settings → Keys, then start a new session.'

export function preflightLlmCredentials(params: {
	wsSettings: WorkspaceSettings
	agent: AgentLlmConfig
	enterprise: boolean
	env?: NodeJS.ProcessEnv
}): { humanMessage: string; detail: string } | null {
	const { wsSettings, agent, enterprise } = params

	// EU-only has exactly one route, so it either runs or says why not. resolveLlmRoute throws the
	// same reasons; this keeps the pre-flight from reporting "nothing configured" for it.
	if (isEuOnlyLlm(wsSettings)) {
		if (agent.provider && agent.provider !== 'anthropic') {
			return {
				humanMessage: euOnlyProviderMessage(agent.provider),
				detail: `EU-only model calls are on, and this agent uses the '${agent.provider}' provider, which cannot run EU-only.`,
			}
		}
		const problem = euOnlyConfigProblem(wsSettings.custom_llm)
		if (problem) {
			return {
				humanMessage: euOnlyIncompleteMessage(problem),
				detail: `EU-only model calls are on but ${problem}. No other route is tried.`,
			}
		}
		return null
	}

	// 1. Agent-level override — mirrors resolveLlmRoute's route #1 INCLUDING its
	//    early return. That function handles only the anthropic provider here;
	//    for any other provider with an agent key it returns `null` immediately,
	//    BEFORE routes 2-5. So the Maskin plan is unreachable for such an agent
	//    and must not be counted as a route for it — checking step 5 anyway is
	//    how an unentitled openai agent used to pass this gate and then launch
	//    into a container with no LLM env at all.
	//
	//    Of the non-anthropic providers only openai is ever injected
	//    (session-manager sets OPENAI_API_KEY, gated on `enterprise`).
	//    `llmProvider` is free text, so anything else has no injection site and
	//    therefore no route.
	if (agent.apiKey && agent.provider !== 'anthropic') {
		if (enterprise && agent.provider === 'openai') return null
		return {
			humanMessage: NO_CREDENTIALS_HUMAN_MESSAGE,
			detail: enterprise
				? `This agent is configured with a '${agent.provider ?? 'unknown'}' API key, which Maskin has no way to pass to the session. Use an Anthropic or OpenAI key, or connect a Claude subscription for the workspace.`
				: 'This agent has its own API key, but the workspace is not entitled to bring its own LLM credentials.',
		}
	}

	// Anthropic from here on. This branch deliberately does NOT early-return
	// when the workspace is unentitled: resolveLlmRoute falls through to routes
	// 2-5 in that case, so the Maskin plan can still carry the session.
	if (agent.apiKey && enterprise) return null

	if (enterprise) {
		// 2. Claude OAuth. Which slot counts depends on the failover flag, and
		//    it has to be read the same way `resolveClaudeCredentialsWithFailover`
		//    reads it. With the flag OFF that function ignores `active_slot` and
		//    goes straight to `primary` — deliberately, so disabling the flag as
		//    an incident kill-switch forces routing back to primary. Checking
		//    `active_slot` unconditionally here would refuse to launch a
		//    workspace left on `active_slot: 'backup'` after the switch was
		//    thrown, which is precisely the state the switch exists to recover.
		if (hasConfiguredOAuthSlot(wsSettings.claude_oauth, params.env)) return null

		// 3. Workspace custom_llm (same completeness bar as buildCustomLlmEnv).
		const custom = wsSettings.custom_llm
		if (
			customEndpointServesAllSessions(custom) &&
			custom?.base_url?.trim() &&
			custom.api_key?.trim() &&
			custom.model?.trim()
		) {
			return null
		}

		// 4. Workspace anthropic api key.
		if (wsSettings.llm_keys?.anthropic) return null

		// 4b. Workspace OpenAI key. Not part of resolveLlmRoute's ladder — it is
		//     injected directly by session-manager after that call returns — but
		//     it is a real route, so a workspace holding only this one must not
		//     be refused a launch.
		if (wsSettings.llm_keys?.openai) return null
	}

	// 5. Maskin plan.
	if (
		buildMaskinPlanEnv(wsSettings.billing, readFallbackConfig(params.env), enterprise, {
			agentModel: undefined,
			pinned: undefined,
		}) !== null
	)
		return null

	// The enterprise wording deliberately does not mention the stored plan: an
	// enterprise workspace is never Maskin-funded, whatever its plan says, so
	// "it is not on a Maskin-funded plan" would send whoever reads this failure
	// off to check billing instead of connecting a credential.
	const detail = enterprise
		? 'No Claude subscription, custom LLM endpoint, or Anthropic/OpenAI API key is configured for this workspace. Enterprise workspaces bring their own LLM and are never routed onto the Maskin-funded plan, so there is no fallback to use.'
		: 'This workspace is not on a Maskin-funded plan and is not entitled to bring its own LLM credentials.'
	return { humanMessage: NO_CREDENTIALS_HUMAN_MESSAGE, detail }
}

export interface ChatCredentials {
	provider: 'anthropic' | 'openai' | 'ollama'
	apiKey: string
	baseUrl?: string
	model: string
	/**
	 * OpenRouter provider preferences, sent as the request body's "provider"
	 * object. Set only on the Maskin-funded fallback route: a customer's own
	 * endpoint or key never gets Maskin's routing policy, and api.openai.com
	 * can reject unknown body fields with a 400.
	 */
	providerPrefs?: ProviderPrefs
}

/**
 * Resolves credentials for a same-process, non-container LLM call (e.g. the
 * conversation-responder's "should I respond" relevance check via
 * `LLMAdapter.chat()`). This is a narrower sibling of `resolveLlmRoute`, not
 * a replacement — that function mints container-CLI env vars for the `claude`
 * binary (including Claude OAuth, which is not a portable bearer token
 * outside that CLI). Priority order mirrors resolveLlmRoute where the
 * concepts overlap:
 *
 *   1. Agent-level api_key (any provider — direct API calls aren't limited
 *      to anthropic the way container env injection is)
 *   2. Workspace custom_llm (OpenAI-compatible endpoint)
 *   3. Claude OAuth is intentionally skipped — see note above
 *   4. Workspace anthropic api_key (`settings.llm_keys.anthropic`)
 *   5. System fallback (MASKIN_FALLBACK_OPENROUTER_KEY), OpenRouter's
 *      OpenAI-compatible endpoint
 *
 * Returns null if no usable credential exists for this narrower, non-OAuth
 * path — this does NOT mean no credential exists at all: `resolveLlmRoute`
 * may still succeed via Claude OAuth once a real session launches. Since this
 * powers a best-effort relevance heuristic rather than a user-facing action,
 * callers should treat null as "the heuristic itself is unavailable," not as
 * "this agent has no credentials," and decide accordingly (e.g. fail open and
 * let the real session launch be the final word) rather than erroring loudly.
 */
export function resolveChatCredentials(params: {
	wsSettings: WorkspaceSettings
	agent: AgentLlmConfig
	/**
	 * The workspace's BYO-LLM entitlement columns. Required, not optional —
	 * `billing.plan` alone cannot answer "may this workspace spend Maskin's
	 * key", so a caller that omitted it would silently reopen the leak this
	 * gate exists to close. Both call sites already `select()` the full row.
	 */
	workspace: { enterpriseGranted: boolean | null; billingOwnerId: string | null }
	/** For the EU-only refusal event. Optional: a caller without it still gets the refusal, just not the count. */
	workspaceId?: string
}): ChatCredentials | null {
	const { wsSettings, agent, workspace } = params

	// EU-only: the narrower chat path speaks OpenAI-style or Anthropic API calls and has no Bedrock
	// route, so it makes no call at all. Callers treat null as "heuristic unavailable".
	if (isEuOnlyLlm(wsSettings)) {
		if (params.workspaceId) {
			trackEuOnlyCallRefused({
				workspaceId: params.workspaceId,
				surface: 'chat',
				reason: 'no_eu_route',
			})
		}
		return null
	}

	if (agent.apiKey && agent.provider) {
		const provider = agent.provider as ChatCredentials['provider']
		if (provider === 'anthropic' || provider === 'openai' || provider === 'ollama') {
			return {
				provider,
				apiKey: agent.apiKey,
				model: agent.model?.trim() || DEFAULT_CHAT_MODEL[provider],
			}
		}
	}

	// Stored keys are sealed at rest. This path is a best-effort heuristic, so a
	// key that cannot be opened is logged and reported as "unavailable" (null),
	// never thrown: only resolveLlmRoute raises the credentials error.
	try {
		const custom = wsSettings.custom_llm
		if (
			customEndpointServesAllSessions(custom) &&
			custom?.base_url?.trim() &&
			custom.api_key?.trim() &&
			custom.model?.trim()
		) {
			return {
				provider: 'openai',
				apiKey: openSecret(custom.api_key.trim(), 'custom_llm.api_key').trim(),
				baseUrl: custom.base_url.trim(),
				model: custom.small_fast_model?.trim() || custom.model.trim(),
			}
		}

		const wsAnthropic = wsSettings.llm_keys?.anthropic
		if (wsAnthropic) {
			return {
				provider: 'anthropic',
				apiKey: openSecret(wsAnthropic, 'llm_keys.anthropic'),
				model: DEFAULT_CHAT_MODEL.anthropic,
			}
		}
	} catch (err) {
		if (!(err instanceof SecretUnreadableError)) throw err
		logger.warn('Saved LLM key cannot be decrypted; chat credentials unavailable', {
			field: err.field,
		})
		return null
	}

	// System fallback — Maskin's own funded OpenRouter account. Only workspaces
	// whose plan Maskin funds may draw on it. A `enterprise` workspace brings its
	// own credentials; if none of the routes above matched, it has none
	// configured, and the correct answer is "no chat-callable credential"
	// rather than quietly billing Maskin.
	// Two independent reasons a workspace may not draw on Maskin's key, and
	// both are needed. `billing.plan === 'enterprise'` is the *result* of
	// connecting a BYO credential — but `billingAfterByoTransition()` leaves
	// `billing` undefined when the workspace never had a billing block, so an
	// entitled workspace can be BYO in every meaningful sense while its plan
	// still reads as the `trial` default. `isEnterprise()` (the
	// `enterprise_granted` column) is what catches
	// that case, and mirrors the `enterprise` param `resolveLlmRoute` takes.
	if (!isMaskinPlanRouted(wsSettings.billing)) return null
	if (isEnterprise(workspace)) return null
	const fallback = readFallbackConfig()
	if (!fallback.apiKey) return null
	const providerPrefs = buildProviderPrefs(fallback)
	return {
		provider: 'openai',
		apiKey: fallback.apiKey,
		// OpenRouter's OpenAI-compatible endpoint lives at /api/v1, distinct
		// from fallback.baseUrl's default ('/api') which targets the Claude
		// CLI's ANTHROPIC_BASE_URL — that shape expects the CLI to append its
		// own Anthropic-style path, ours needs the OpenAI-style /v1 prefix.
		baseUrl: 'https://openrouter.ai/api/v1',
		model: fallback.smallModel ?? fallback.model ?? DEFAULT_CHAT_MODEL.openai,
		...(providerPrefs && { providerPrefs }),
	}
}

/**
 * OpenAI Realtime (gpt-realtime) audio rates for Voice v1, in USD per second of
 * audio. Anchors from the tech spec §Cost pipeline: $0.06/min in, $0.24/min
 * out. Voice is billed to the operator's MASKIN_VOICE_OPENAI_API_KEY, not to a
 * workspace route, so these sit beside the model pricing rather than in it.
 */
export const VOICE_REALTIME_INPUT_USD_PER_AUDIO_SECOND = 0.001
export const VOICE_REALTIME_OUTPUT_USD_PER_AUDIO_SECOND = 0.004

/** Dollar cost of one voice call, rounded to the 6 decimals voice_sessions.total_cost_usd stores. */
export function computeVoiceCostUsd(inputAudioSeconds: number, outputAudioSeconds: number): number {
	const usd =
		inputAudioSeconds * VOICE_REALTIME_INPUT_USD_PER_AUDIO_SECOND +
		outputAudioSeconds * VOICE_REALTIME_OUTPUT_USD_PER_AUDIO_SECOND
	return Math.round(usd * 1e6) / 1e6
}
