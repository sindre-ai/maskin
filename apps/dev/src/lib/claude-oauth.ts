import type { Database } from '@maskin/db'
import { sessions, workspaces } from '@maskin/db/schema'
import { CLAUDE_OAUTH_CLIENT_ID, CLAUDE_TOKEN_URL } from '@maskin/shared'
import { and, eq, sql } from 'drizzle-orm'
import {
	type OAuthSlotKind,
	readSlots,
	resolveActiveSlot,
	writeRefreshError,
	writeSlot,
} from './claude-oauth-slots'
import { decrypt, encrypt } from './crypto'
import { logger } from './logger'
import { Sentry } from './sentry'

/**
 * Hard ceiling on every network call made while resolving Claude credentials
 * (this token refresh, and `probeClaudeSubscription` in claude-failover.ts).
 *
 * These calls sit on the session-launch path, before the session row leaves
 * `starting`. A hung socket here is not a slow start — it is a session that
 * never launches and never fails, invisible until the 10-minute zombie reaper
 * force-fails it with a generic message. Bounding it well under that window
 * turns the hang into a classified, reported failure (a refresh timeout is
 * normalised to a transport error, so it retries the primary rather than
 * failing over on our own network blip).
 */
export const CLAUDE_CREDENTIAL_TIMEOUT_MS = 15_000

/**
 * Runtime kill-switch for keeping the Claude refresh token out of agent
 * containers. Default is OFF: only the literal string `true` enables it, until
 * the launch check (one real session start in the real image with no refresh
 * token) has passed, so a missing env keeps today's behaviour. On, the platform refreshes at
 * session launch with a session-sized buffer and the container is handed an
 * access token only. Off restores today's behaviour exactly: the container gets
 * the refresh token and the default 10 minute buffer.
 */
export const CLAUDE_PLATFORM_REFRESH_FLAG_ENV = 'MASKIN_CLAUDE_PLATFORM_REFRESH_ENABLED'

/** Setting for how much access-token life a session launch must start with. */
export const CLAUDE_LAUNCH_BUFFER_ENV = 'CLAUDE_LAUNCH_BUFFER_MS'

/**
 * Default launch buffer: 3 h. A launch refreshes only below the smaller of this,
 * half the token's lifetime and CLAUDE_LAUNCH_SAFE_TOKEN_LEFT_MS (2 h 15 min),
 * so with the default the 2 h 15 min line is the one that counts.
 */
export const DEFAULT_CLAUDE_LAUNCH_BUFFER_MS = 3 * 60 * 60 * 1000

export function isClaudePlatformRefreshEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return (env[CLAUDE_PLATFORM_REFRESH_FLAG_ENV] ?? '').trim().toLowerCase() === 'true'
}

/** The launch buffer setting; anything that is not a positive number falls back to the default. */
export function readClaudeLaunchBufferMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env[CLAUDE_LAUNCH_BUFFER_ENV])
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_CLAUDE_LAUNCH_BUFFER_MS
}

/**
 * How far ahead of expiry a slot must be refreshed. A number is a fixed buffer.
 * `{ launchMs }` is the session-launch policy: the setting, capped at half the
 * slot's access-token lifetime. A slot whose lifetime is not known yet (the map
 * below is empty after every restart) is judged against
 * ASSUMED_CLAUDE_ACCESS_TOKEN_LIFETIME_MS instead of being refreshed.
 */
export type RefreshBuffer = number | { launchMs: number }

/**
 * Access-token lifetime assumed for a slot that has not refreshed since the api
 * started: the 8 hours observed on real tokens. Forcing a refresh here instead
 * (to learn the real lifetime) made every deploy refresh a token with hours
 * left, and a refresh revokes the access token every running session holds, so
 * each deploy killed the sessions then running ("OAuth token revoked").
 *
 * Safe if the real lifetime is shorter: the half-life cap then still lands at
 * the launch buffer for any lifetime of 6 h or less, so the slot refreshes at
 * least as early as it would with the lifetime known, and the first refresh
 * replaces this guess with the real value.
 */
export const ASSUMED_CLAUDE_ACCESS_TOKEN_LIFETIME_MS = 8 * 60 * 60 * 1000

/**
 * Access-token lifetime per workspace+slot, in memory only (no extra storage).
 * Set by every refresh through refreshSlotSingleFlight. Empty after a restart,
 * where ASSUMED_CLAUDE_ACCESS_TOKEN_LIFETIME_MS stands in until a slot refreshes.
 */
const slotLifetimesMs = new Map<string, number>()

/** Test seam: forget every learned lifetime. */
export function resetClaudeSlotLifetimes(): void {
	slotLifetimesMs.clear()
}

/**
 * Token life a session launch needs to be safe: the 2 h session cap plus 15
 * minutes. A launch with more than this left goes ahead on the current token.
 * Refreshing earlier gains nothing and revokes the token of every session that
 * is still running, so the launch policy never refreshes above this line.
 */
export const CLAUDE_LAUNCH_SAFE_TOKEN_LEFT_MS = 2 * 60 * 60 * 1000 + 15 * 60 * 1000

function needsRefresh(key: string, expiresAt: number, buffer: RefreshBuffer): boolean {
	if (typeof buffer === 'number') return expiresAt <= Date.now() + buffer
	const lifetime = slotLifetimesMs.get(key) ?? ASSUMED_CLAUDE_ACCESS_TOKEN_LIFETIME_MS
	const effectiveMs = Math.min(buffer.launchMs, lifetime / 2, CLAUDE_LAUNCH_SAFE_TOKEN_LEFT_MS)
	return expiresAt <= Date.now() + effectiveMs
}

/**
 * How many running sessions hold the access token of a slot. A refresh revokes
 * that token, so each of them dies with "OAuth token revoked". Sessions record
 * the slot they launched on in config.llm_oauth_slot.
 *
 * Returns null when the count cannot be read: the callers treat that as
 * "unknown" and never let it block a launch or a refresh.
 */
export async function countRunningSessionsOnSlot(
	db: Pick<Database, 'select'>,
	workspaceId: string,
	slot: string,
): Promise<number | null> {
	try {
		const rows = await db
			.select({ n: sql<number>`count(*)::int` })
			.from(sessions)
			.where(
				and(
					eq(sessions.workspaceId, workspaceId),
					eq(sessions.status, 'running'),
					sql`${sessions.config}->>'llm_oauth_slot' = ${slot}`,
				),
			)
		const n = Number(Array.isArray(rows) ? rows[0]?.n : undefined)
		return Number.isFinite(n) ? n : 0
	} catch (err) {
		logger.warn('Could not count running sessions on a Claude OAuth slot', {
			workspaceId,
			slot,
			error: err instanceof Error ? err.message : String(err),
		})
		return null
	}
}

/**
 * A launch that has to refresh a token still held by running sessions is held
 * on the dispatch queue (not inside the launch, where the 5 minute boot-stall
 * sweep would close it) and asked again every poll interval.
 */
export const CLAUDE_REFRESH_HOLD_POLL_MS = 15_000
/** Session config key that remembers when a launch was first held (ms since epoch). */
export const REFRESH_HOLD_CONFIG_KEY = 'refresh_hold_since'
/**
 * The longest a launch is held: the 2 h session cap. Sessions that started
 * while the token still had more than CLAUDE_LAUNCH_SAFE_TOKEN_LEFT_MS left
 * are done by then, so this is a safety net more than a normal exit.
 */
export const CLAUDE_REFRESH_HOLD_MAX_MS = 2 * 60 * 60 * 1000
/** Never hold a launch past this much remaining token life. */
const HOLD_MIN_TOKEN_LIFE_MS = 5 * 60 * 1000

/** Thrown by a launch that must wait for running sessions before the token is refreshed. */
export class ClaudeRefreshHoldError extends Error {
	constructor(
		readonly retryInMs: number,
		readonly runningSessions: number,
		/** When this launch was first held (ms since epoch). */
		readonly heldSince: number,
	) {
		super(
			`Claude token refresh is waiting for ${runningSessions} running session(s) to finish; the launch is held`,
		)
		this.name = 'ClaudeRefreshHoldError'
	}
}

export type RefreshHoldDecision =
	| { action: 'go'; timedOut: boolean; runningSessions: number }
	| { action: 'hold'; runningSessions: number; heldSince: number }

/**
 * Called by a session launch before it resolves credentials. When the slot's
 * token is inside the launch buffer (the launch is about to refresh it) and
 * sessions on that slot are still running, the launch must wait for them so the
 * refresh does not revoke their token. This only decides; the caller holds the
 * launch. `heldSince` is when this launch was first held (null on the first
 * ask). Once the hold has lasted CLAUDE_REFRESH_HOLD_MAX_MS, or the token is
 * about to expire anyway, the answer is go: the refresh happens and hits the
 * running sessions, and that is logged and sent to Sentry.
 *
 * Fails open: anything unreadable means go.
 */
export async function decideRefreshHold(
	db: Database,
	workspaceId: string,
	buffer: RefreshBuffer,
	heldSince: number | null,
): Promise<RefreshHoldDecision> {
	const goNow: RefreshHoldDecision = { action: 'go', timedOut: false, runningSessions: 0 }
	try {
		const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1)
		const settings = (ws?.settings as Record<string, unknown>) ?? {}
		const active = resolveActiveSlot(settings.claude_oauth)
		const key = active ? `${workspaceId}:${active.slot}` : ''
		// Nothing to refresh (or someone else already did): go.
		if (!active || !needsRefresh(key, active.data.expiresAt, buffer)) return goNow
		const running = (await countRunningSessionsOnSlot(db, workspaceId, active.slot)) ?? 0
		if (running === 0) return goNow
		const now = Date.now()
		const since = heldSince ?? now
		const deadline = Math.min(
			since + CLAUDE_REFRESH_HOLD_MAX_MS,
			active.data.expiresAt - HOLD_MIN_TOKEN_LIFE_MS,
		)
		if (now < deadline) return { action: 'hold', runningSessions: running, heldSince: since }
		logger.warn('Claude OAuth refresh will revoke running sessions: hold ran out', {
			workspaceId,
			slot: active.slot,
			runningSessions: running,
			heldMs: now - since,
		})
		try {
			Sentry.captureMessage('Claude OAuth refresh hold timed out', {
				level: 'warning',
				tags: { workspace_id: workspaceId, slot: active.slot },
				extra: { workspaceId, slot: active.slot, runningSessions: running, heldMs: now - since },
				fingerprint: ['claude-oauth-hold-timeout'],
			})
		} catch (sentryErr) {
			logger.warn('Could not send the Claude OAuth hold timeout to Sentry', {
				error: sentryErr instanceof Error ? sentryErr.message : String(sentryErr),
			})
		}
		return { action: 'go', timedOut: true, runningSessions: running }
	} catch (err) {
		logger.warn('Claude OAuth hold check failed, launching without it', {
			workspaceId,
			error: err instanceof Error ? err.message : String(err),
		})
		return goNow
	}
}

/**
 * Leave a durable record of a refresh and how many running sessions held the
 * token it revoked (Sentry; logs are off in production). A non-zero count is a
 * warning: those sessions fail with "OAuth token revoked". Never throws.
 */
function recordClaudeRefresh(params: {
	workspaceId: string
	slot: string
	runningSessions: number | null
}): void {
	const { workspaceId, slot, runningSessions } = params
	logger.info('Claude OAuth token refreshed', { workspaceId, slot, runningSessions })
	try {
		Sentry.captureMessage('Claude OAuth token refreshed', {
			level: runningSessions ? 'warning' : 'info',
			tags: {
				workspace_id: workspaceId,
				slot,
				sessions_hit: runningSessions === null ? 'unknown' : runningSessions > 0 ? 'yes' : 'no',
			},
			extra: { workspaceId, slot, runningSessions, refreshedAt: new Date().toISOString() },
			fingerprint: ['claude-oauth-refreshed', runningSessions ? 'hit' : 'clean'],
		})
	} catch (sentryErr) {
		console.error('[sentry] captureMessage failed', sentryErr)
	}
}

export interface ClaudeOAuthTokens {
	accessToken: string
	refreshToken: string
	expiresAt: number
	subscriptionType?: string
	scopes?: string[]
	nickname?: string
}

interface TokenResponse {
	access_token: string
	refresh_token?: string
	expires_in: number
	scope?: string
	subscription_type?: string
}

/**
 * Thrown by `refreshClaudeToken` for every failure of the token endpoint call
 * (non-2xx, timeout, network error). The message is exactly what the bare
 * `Error` carried before: `classifierInputFromError` in claude-failover.ts
 * parses the status out of it. The structured fields exist only so
 * `reportClaudeRefreshFailure` can record a failure without parsing text.
 *
 * `errorType` is the token endpoint's OAuth error code (invalid_grant, ...) or
 * `timeout` / `network` / `unknown`. It is always a short [a-z0-9_.-] string,
 * never response text, so it is safe to store.
 */
export class ClaudeTokenRefreshError extends Error {
	readonly status: number | null
	readonly errorType: string
	constructor(message: string, status: number | null, errorType: string, cause?: unknown) {
		super(message, { cause })
		this.status = status
		this.errorType = errorType
	}
}

const ERROR_TYPE_PATTERN = /^[a-z0-9_.-]{1,64}$/i

/** OAuth error code from a token endpoint body: {error: "x"} or {error: {type: "x"}}. */
function parseErrorType(body: string): string {
	try {
		const parsed = JSON.parse(body) as { error?: unknown } | null
		const error = parsed?.error
		const candidate = typeof error === 'string' ? error : (error as { type?: unknown } | null)?.type
		if (typeof candidate === 'string' && ERROR_TYPE_PATTERN.test(candidate)) return candidate
	} catch {
		// Not JSON: nothing in it is safe to keep.
	}
	return 'unknown'
}

/** Which code path asked for the refresh. */
export type ClaudeRefreshCaller = 'session_start' | 'failover_recovery' | 'keys_status'

/**
 * Leave a durable record of a failed token refresh as a Sentry event (logs are
 * off in production, and the api's own stdout only survives about a minute).
 *
 * Only failures of the token endpoint call itself are recorded; anything else
 * a caller's try block can throw (a DB write, say) is not a refresh failure
 * and is ignored. Fields are an allowlist: ids, status, the OAuth error code,
 * the caller and a timestamp. The error message is deliberately left out
 * because it carries the endpoint's response body.
 *
 * Never throws and never changes what the caller does next.
 */
export function reportClaudeRefreshFailure(params: {
	workspaceId: string
	slot: string
	caller: ClaudeRefreshCaller
	error: unknown
	/** When given, the failure is also stored on the workspace row (see recordClaudeRefreshError). */
	db?: Database
}): void {
	const { workspaceId, slot, caller, error, db } = params
	if (!(error instanceof ClaudeTokenRefreshError)) return
	if (db) void recordClaudeRefreshError(db, { workspaceId, slot, caller, error })
	try {
		const status = error.status === null ? 'none' : String(error.status)
		Sentry.captureMessage('Claude OAuth token refresh failed', {
			level: 'warning',
			// workspace_id is a tag so an alert rule can filter on it: the title is
			// shared by every workspace on the server.
			tags: {
				workspace_id: workspaceId,
				caller,
				slot,
				http_status: status,
				error_type: error.errorType,
			},
			extra: {
				workspaceId,
				slot,
				caller,
				httpStatus: error.status,
				errorType: error.errorType,
				failedAt: new Date().toISOString(),
			},
			fingerprint: ['claude-oauth-refresh-failed', caller, status, error.errorType],
		})
	} catch (sentryErr) {
		console.error('[sentry] captureMessage failed', sentryErr)
	}
}

type RecordRefreshErrorParams = {
	workspaceId: string
	slot: string
	caller: ClaudeRefreshCaller
	error: ClaudeTokenRefreshError
}

/**
 * Keep the last refresh failure of a slot on the workspace row
 * (settings.claude_oauth.refresh_errors.<slot>), so it can be read with a query
 * when the container logs are gone. Only the status, the OAuth error code, the
 * caller and the time are stored, never token values or response text.
 *
 * Best effort: never throws and never changes what the caller does next.
 */
export async function recordClaudeRefreshError(
	db: Database,
	params: RecordRefreshErrorParams,
): Promise<void> {
	const { workspaceId, slot, caller, error } = params
	try {
		await db.transaction(async (tx) => {
			await applyWorkspaceRowTimeouts(tx)
			const [latest] = await tx
				.select()
				.from(workspaces)
				.where(eq(workspaces.id, workspaceId))
				.for('update')
				.limit(1)
			if (!latest) return
			const latestSettings = (latest.settings as Record<string, unknown>) ?? {}
			// Only a slot that still exists gets a record: a disconnect that raced
			// this write must not leave an orphan behind.
			if (!readSlots(latestSettings.claude_oauth)[slot]) return
			const nextOAuth = writeRefreshError(latestSettings.claude_oauth, slot, {
				at: Date.now(),
				status: error.status,
				error_type: error.errorType,
				caller,
			})
			await tx
				.update(workspaces)
				.set({
					settings: { ...latestSettings, claude_oauth: nextOAuth },
					updatedAt: new Date(),
				})
				.where(eq(workspaces.id, workspaceId))
		})
	} catch (err) {
		logger.warn('Failed to store the last Claude OAuth refresh error', {
			workspaceId,
			slot,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Refresh an expired access token using the refresh token.
 * Returns updated tokens (new access token, possibly new refresh token).
 */
export async function refreshClaudeToken(tokens: ClaudeOAuthTokens): Promise<ClaudeOAuthTokens> {
	const body = {
		grant_type: 'refresh_token',
		client_id: CLAUDE_OAUTH_CLIENT_ID,
		refresh_token: tokens.refreshToken,
	}

	let res: Response
	try {
		res = await fetch(CLAUDE_TOKEN_URL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(CLAUDE_CREDENTIAL_TIMEOUT_MS),
		})
	} catch (err) {
		const timedOut =
			err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
		throw new ClaudeTokenRefreshError(
			err instanceof Error ? err.message : String(err),
			null,
			timedOut ? 'timeout' : 'network',
			err,
		)
	}

	if (!res.ok) {
		const text = await res.text()
		throw new ClaudeTokenRefreshError(
			`Token refresh failed (${res.status}): ${text}`,
			res.status,
			parseErrorType(text),
		)
	}

	const data = (await res.json()) as TokenResponse
	return {
		accessToken: data.access_token,
		refreshToken: data.refresh_token ?? tokens.refreshToken,
		expiresAt: Date.now() + data.expires_in * 1000,
		subscriptionType: tokens.subscriptionType,
		scopes: data.scope?.split(' ') ?? tokens.scopes,
		// The nickname is user-authored metadata that happens to ride along in
		// the token record. Rebuilding the record without it here is what made
		// nicknames vanish on their own: the refreshed blob is persisted over
		// the slot wholesale, so anything dropped here is dropped from storage.
		// The same is true of every other non-token field on the record — add
		// new ones HERE, not only to the interface.
		nickname: tokens.nickname,
	}
}

/**
 * Refresh tokens if they expire within the given buffer (default 10 minutes).
 * Returns the original tokens if still valid, or refreshed tokens.
 */
export async function refreshClaudeTokenIfNeeded(
	tokens: ClaudeOAuthTokens,
	bufferMs = 10 * 60 * 1000,
): Promise<{ tokens: ClaudeOAuthTokens; refreshed: boolean }> {
	if (tokens.expiresAt > Date.now() + bufferMs) {
		return { tokens, refreshed: false }
	}

	logger.info('Claude OAuth token expiring soon, refreshing...')
	const refreshed = await refreshClaudeToken(tokens)
	return { tokens: refreshed, refreshed: true }
}

export interface EncryptedOAuthData {
	encryptedAccessToken: string
	encryptedRefreshToken: string
	expiresAt: number
	subscriptionType?: string
	scopes?: string[]
	nickname?: string
}

/**
 * Decrypt stored OAuth data into usable tokens.
 */
export function decryptOAuthData(data: EncryptedOAuthData): ClaudeOAuthTokens {
	return {
		accessToken: decrypt(data.encryptedAccessToken),
		refreshToken: decrypt(data.encryptedRefreshToken),
		expiresAt: data.expiresAt,
		subscriptionType: data.subscriptionType,
		scopes: data.scopes,
		nickname: data.nickname,
	}
}

/**
 * Encrypt plaintext tokens into the stored format.
 */
export function encryptOAuthTokens(tokens: ClaudeOAuthTokens): EncryptedOAuthData {
	return {
		encryptedAccessToken: encrypt(tokens.accessToken),
		encryptedRefreshToken: encrypt(tokens.refreshToken),
		expiresAt: tokens.expiresAt,
		subscriptionType: tokens.subscriptionType,
		scopes: tokens.scopes,
		nickname: tokens.nickname,
	}
}

/**
 * Carry a slot's nickname from what is already stored onto a blob that is
 * about to replace it. The nickname is not token material: a write that only
 * means to rotate credentials must not silently erase how the credential is
 * labelled.
 *
 * An incoming value always wins, so a rename still takes effect; only
 * `undefined` falls back to what was there.
 */
export function preserveSlotLabels(
	incoming: EncryptedOAuthData,
	stored: EncryptedOAuthData | undefined,
): EncryptedOAuthData {
	if (!stored) return incoming
	const next = { ...incoming }
	if (next.nickname === undefined && stored.nickname !== undefined) {
		next.nickname = stored.nickname
	}
	return next
}

/**
 * Ceilings for the transactions that take a row lock on `workspaces` to write
 * OAuth slot state. Normal holds last milliseconds, so these only ever fire on
 * a stuck holder. Both sit under the 30s launch guard
 * (`CREDENTIAL_RESOLUTION_TIMEOUT_MS`) so the slot write gives up first and the
 * launch fails with a database error rather than only the generic timeout.
 * `lock_timeout` bounds the wait for the row; `statement_timeout` bounds any
 * single statement, including one that is slow after the lock is granted.
 */
export const WORKSPACE_ROW_LOCK_TIMEOUT_MS = 5_000
export const WORKSPACE_ROW_STATEMENT_TIMEOUT_MS = 10_000

/**
 * Apply the ceilings above to the current transaction (`set_config(..., true)`
 * is `SET LOCAL`, so they end with the transaction). Run it before the
 * `SELECT ... FOR UPDATE`. A wait that exceeds `lock_timeout` raises SQLSTATE
 * 55P03; one that exceeds `statement_timeout` raises 57014.
 */
export async function applyWorkspaceRowTimeouts(tx: Pick<Database, 'execute'>): Promise<void> {
	await tx.execute(
		sql`SELECT set_config('lock_timeout', ${`${WORKSPACE_ROW_LOCK_TIMEOUT_MS}ms`}, true), set_config('statement_timeout', ${`${WORKSPACE_ROW_STATEMENT_TIMEOUT_MS}ms`}, true)`,
	)
}

/**
 * Persist a freshly-refreshed encrypted token blob into the given slot on a
 * workspace, without clobbering any other slot or failover state a concurrent
 * refresh may have written. Wraps the read-modify-write in a transaction with
 * `SELECT ... FOR UPDATE` so two parallel refreshes targeting different slots
 * on the same workspace row serialize at the DB level — each one sees the
 * other's fresh data on its locked re-read and merges its slot on top via
 * `writeSlot`. The lock spans only the brief read+update; the network refresh
 * happens beforehand.
 */
export async function persistRefreshedSlot(
	db: Database,
	workspaceId: string,
	slot: OAuthSlotKind,
	encrypted: EncryptedOAuthData,
): Promise<void> {
	await db.transaction((tx) => writeRefreshedSlot(tx, workspaceId, slot, encrypted))
}

/**
 * The body of persistRefreshedSlot, for a caller that already holds a
 * transaction (refreshSlotSingleFlight keeps one open across the whole refresh).
 */
async function writeRefreshedSlot(
	tx: Pick<Database, 'select' | 'update' | 'execute'>,
	workspaceId: string,
	slot: OAuthSlotKind,
	encrypted: EncryptedOAuthData,
): Promise<void> {
	await applyWorkspaceRowTimeouts(tx)
	const [latest] = await tx
		.select()
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.for('update')
		.limit(1)
	if (!latest) return
	const latestSettings = (latest.settings as Record<string, unknown>) ?? {}
	// Second line of defence for the nickname: this function only ever
	// persists refreshed TOKENS, so it must never be the thing that clears
	// a label. A rename racing a refresh would otherwise be lost, since
	// `encrypted` was built from a snapshot taken before the lock.
	const stored = readSlots(latestSettings.claude_oauth)[slot]
	const merged = preserveSlotLabels(encrypted, stored)
	const nextOAuth = writeSlot(latestSettings.claude_oauth, slot, merged)
	await tx
		.update(workspaces)
		.set({
			settings: { ...latestSettings, claude_oauth: nextOAuth },
			updatedAt: new Date(),
		})
		.where(eq(workspaces.id, workspaceId))
}

const slotRefreshTails = new Map<string, Promise<unknown>>()

/**
 * In-process mutex per workspace+slot. Callers queue behind the previous one
 * for at most CLAUDE_CREDENTIAL_TIMEOUT_MS, so a hung refresh cannot stall
 * every session start behind it. The timeout error carries no HTTP status, so
 * the failover classifier reads it as a transient transport failure.
 */
async function withSlotRefreshLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const previous = slotRefreshTails.get(key)
	const run = (async () => {
		if (previous) {
			let timer: ReturnType<typeof setTimeout> | undefined
			const timedOut = new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error('Timed out waiting for a concurrent Claude token refresh')),
					CLAUDE_CREDENTIAL_TIMEOUT_MS,
				)
			})
			try {
				await Promise.race([previous, timedOut])
			} finally {
				clearTimeout(timer)
			}
		}
		return fn()
	})()
	const tail = run.then(
		() => undefined,
		() => undefined,
	)
	slotRefreshTails.set(key, tail)
	void tail.then(() => {
		if (slotRefreshTails.get(key) === tail) slotRefreshTails.delete(key)
	})
	return run
}

function isLockNotAvailable(err: unknown): boolean {
	for (let e: unknown = err, depth = 0; e && depth < 3; depth++) {
		// SQLSTATE 55P03 = lock_not_available, raised when lock_timeout expires.
		if (typeof e === 'object' && (e as { code?: unknown }).code === '55P03') return true
		e = e instanceof Error ? e.cause : undefined
	}
	return false
}

/**
 * Take the database lock for one workspace+slot refresh, held until the
 * surrounding transaction ends. Waiting is bounded by the same ceiling as the
 * in-process queue and fails with the same error, which carries no HTTP status,
 * so the failover classifier reads it as a transient failure. Callers then
 * set the shorter row-lock ceilings (applyWorkspaceRowTimeouts) for their writes.
 */
async function lockSlotRefresh(tx: Pick<Database, 'execute'>, key: string): Promise<void> {
	await tx.execute(
		sql`SELECT set_config('lock_timeout', ${`${CLAUDE_CREDENTIAL_TIMEOUT_MS}ms`}, true)`,
	)
	try {
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtextextended(${`claude_refresh:${key}`}::text, 0))`,
		)
	} catch (err) {
		if (isLockNotAvailable(err)) {
			throw new Error('Timed out waiting for a concurrent Claude token refresh', { cause: err })
		}
		throw err
	}
}

/**
 * Single-flight refresh of one slot: the only path that may spend a slot's
 * refresh token. Callers inside the expiry buffer queue per workspace+slot, in
 * this process and, through a database advisory lock, across processes; the
 * lock spans re-read, refresh and persist, and each waiter re-reads the slot so
 * it skips the refresh when the caller ahead of it already wrote fresh tokens.
 * The lock is never held across the subscription probe.
 *
 * If the token endpoint rejects the refresh token but the stored one has since
 * changed (another process rotated it), the stored tokens are returned instead
 * of the error, so the slot is not failed over for a race it did not lose.
 */
export async function refreshSlotSingleFlight(
	db: Database,
	workspaceId: string,
	slot: OAuthSlotKind,
	stored: EncryptedOAuthData,
	bufferMs: RefreshBuffer = 10 * 60 * 1000,
): Promise<{ tokens: ClaudeOAuthTokens; refreshed: boolean }> {
	const key = `${workspaceId}:${slot}`
	if (!needsRefresh(key, stored.expiresAt, bufferMs)) {
		return { tokens: decryptOAuthData(stored), refreshed: false }
	}
	return withSlotRefreshLock(key, () =>
		// One transaction spans lock, re-read, refresh and persist, so the database
		// lock holds for the whole refresh and is released only after the new
		// tokens are committed. The in-process queue above only covers one
		// process; the app can run more than one.
		db.transaction(async (tx) => {
			await lockSlotRefresh(tx, key)
			const readStored = async () => {
				const [ws] = await tx
					.select()
					.from(workspaces)
					.where(eq(workspaces.id, workspaceId))
					.limit(1)
				const settings = (ws?.settings as Record<string, unknown>) ?? {}
				return readSlots(settings.claude_oauth)[slot]
			}
			const tokens = decryptOAuthData((await readStored()) ?? stored)
			try {
				if (!needsRefresh(key, tokens.expiresAt, bufferMs)) return { tokens, refreshed: false }
				logger.info('Claude OAuth token expiring soon, refreshing...')
				// Counted just before the call: these are the sessions the refresh revokes.
				const runningSessions = await countRunningSessionsOnSlot(tx, workspaceId, slot)
				const refreshedTokens = await refreshClaudeToken(tokens)
				recordClaudeRefresh({ workspaceId, slot, runningSessions })
				// Lower bound on the real lifetime (expires_in minus the call's own
				// latency), so the half-life guard errs on the safe side.
				const lifetimeMs = refreshedTokens.expiresAt - Date.now()
				if (Number.isFinite(lifetimeMs) && lifetimeMs > 0) slotLifetimesMs.set(key, lifetimeMs)
				await writeRefreshedSlot(tx, workspaceId, slot, encryptOAuthTokens(refreshedTokens))
				return { tokens: refreshedTokens, refreshed: true }
			} catch (err) {
				const latest = await readStored().catch(() => undefined)
				if (latest && decrypt(latest.encryptedRefreshToken) !== tokens.refreshToken) {
					// Another process spent the refresh token first. The advisory lock
					// should make this rare, so a repeat means something outside this
					// path (a container's own refresh, say) is rotating the token.
					logger.warn('Claude OAuth refresh lost a race, using the stored tokens', {
						workspaceId,
						slot,
						error: err instanceof ClaudeTokenRefreshError ? err.errorType : 'other',
					})
					return { tokens: decryptOAuthData(latest), refreshed: false }
				}
				throw err
			}
		}),
	)
}

/**
 * Load, refresh if needed, and persist OAuth tokens for a workspace.
 * Returns the fresh access token or null if no OAuth is configured.
 */
export async function getValidOAuthToken(
	db: Database,
	workspaceId: string,
	bufferMs = 10 * 60 * 1000,
	caller: ClaudeRefreshCaller = 'session_start',
): Promise<{ accessToken: string; tokens: ClaudeOAuthTokens } | null> {
	const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1)
	const wsSettings = (ws?.settings as Record<string, unknown>) ?? {}
	const active = resolveActiveSlot(wsSettings.claude_oauth)

	if (!active) return null

	let result: Awaited<ReturnType<typeof refreshSlotSingleFlight>>
	try {
		result = await refreshSlotSingleFlight(db, workspaceId, active.slot, active.data, bufferMs)
	} catch (error) {
		reportClaudeRefreshFailure({ workspaceId, slot: active.slot, caller, error, db })
		throw error
	}
	const { tokens: fresh, refreshed } = result
	if (refreshed) logger.info('Refreshed Claude OAuth token', { workspaceId, slot: active.slot })

	return { accessToken: fresh.accessToken, tokens: fresh }
}
