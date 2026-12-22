import { createHash } from 'node:crypto'
import { KmsConfigError, KmsDecryptError } from '@maskin/auth/kms'
import type { Database } from '@maskin/db'
import {
	INTEGRATION_STATUS_ACTIVE,
	idempotencyRecords,
	integrations,
	linkedinToolCalls,
} from '@maskin/db/schema'
import type { LinkedInMcpInstanceConfig } from '@maskin/mcp/linkedin'
import { deregisterLinkedInMcpInstance } from '@maskin/mcp/linkedin'
import type { StorageProvider } from '@maskin/storage'
import { and, eq, lt } from 'drizzle-orm'
import { z } from 'zod'
import { recordEvent } from '../../../events/record-event'
import { logger } from '../../../logger'
import { isWorkspaceMember } from '../../../workspace-auth'
import {
	CredentialNotFoundError,
	CredentialPendingError,
	CredentialUnavailableError,
	CredentialUndoneError,
	ScopeDeniedError,
} from '../../errors'
import { findIntegrationRow, getCredential } from '../../lookup'
import { readContextFor } from '../../read-context'
import { type ActionRecorder, LinkedInActionRefusal } from './action-log'
import { type LinkedInFileAttachment, isVideoType, loadPostMedia } from './attachment'
import { deleteUnipileAccountBestEffort } from './disconnect'
import {
	LinkedInIntegrationError,
	PageAdminRevokedError,
	RETRY_POLICY_BY_CODE,
	classifyLinkedInResponse,
	computeBackoffMs,
	delay,
	isAccountStatusRevoked,
	isLinkedInIntegrationError,
	redactedUpstreamReason,
} from './errors'
import { greetingFirstName, greetingMatchesProfile } from './greeting-name'
import {
	type InmailBalance,
	type InmailCredits,
	UNKNOWN_INMAIL_BALANCE,
	deriveInmailBalance,
	parseInmailCredits,
} from './inmail'
import {
	REINVITE_LOCK_DAYS,
	type SentListCaches,
	WITHDRAW_MIN_AGE_DAYS,
	addDays,
	findFirstSeen,
	findPriorWithdrawal,
	findSentInvitation,
	forgetSentInvitation,
	recordFirstSeen,
} from './invitation-withdrawal'
import {
	type SentInvitation,
	inviteAgeDays,
	nextSentOffset,
	parseSentInvitations,
} from './invitations'
import { slugFromLinkedinUrl } from './linkedin-slug'
import { validateMentions } from './mentions'
import { parsePostId, withAcceptedForms } from './post-id'
import type {
	LinkedInClient,
	LinkedInConnectionRequestResponse,
	LinkedInConversation,
	LinkedInListConversationsResponse,
	LinkedInSendMessageResponse,
} from './unipile-client'
import {
	type LinkedInMention,
	buildPeopleSearchUrl,
	createLinkedInHttpClient,
	normalizeProfileIdentifier,
} from './unipile-client'
import { buildLinkedInClientForWebhook, handleUnipileAccountReconnect } from './webhook'

/**
 * Provider-side operations for the LinkedIn (LinkedIn-backed) message verbs.
 *
 * These were extracted from `routes/integrations-linkedin-unipile.ts` when
 * LinkedIn gained its own MCP server: the REST routes and the in-process MCP
 * server (`mcp-server.ts`) are two callers of the same three operations, and
 * the credential lookup, six-class error taxonomy, retry policy and
 * idempotency dedup must not be reimplemented per caller. The route file
 * keeps only the HTTP shell (header parsing, status mapping); everything that
 * decides what happens lives here.
 *
 * Every operation is actor-scoped: LinkedIn credentials are keyed by
 * (workspace, actor, provider), so the calling actor's own connected identity
 * is the one that sends. This is deliberately unlike Slack, whose bot token is
 * workspace-wide.
 */

const PROVIDER = 'linkedin-unipile'

// ── Message verbs (send-message / reply / list-conversations) ─────────────

type StoredLinkedInCredentials = {
	account_id: string
	account_status?: string
}

const IDEMPOTENCY_SCOPE_PREFIX = `${PROVIDER}:`

type ClientOverride = {
	build: (credentials: StoredLinkedInCredentials) => LinkedInClient
}

let clientOverride: ClientOverride | null = null

/**
 * Build (or return the injected) LinkedIn client. Tests inject a client via
 * `__setLinkedInClientForTests` so the routes don't have to touch the real
 * fetch during unit tests.
 */
export function buildLinkedInClient(credentials: StoredLinkedInCredentials): LinkedInClient {
	if (clientOverride) return clientOverride.build(credentials)
	const baseUrl = process.env.UNIPILE_BASE_URL
	const apiKey = process.env.UNIPILE_API_KEY
	if (!baseUrl || !apiKey) {
		throw new LinkedInIntegrationError(
			'LINKEDIN_UNAVAILABLE',
			'LinkedIn client is not configured (missing UNIPILE_BASE_URL or UNIPILE_API_KEY)',
		)
	}
	return createLinkedInHttpClient({ baseUrl, apiKey })
}

/**
 * Test-only seam: allow a Vitest suite to replace the client used by the
 * routes without spinning up a fake fetch. Must be reset in `afterEach` of
 * every test that touches it. Not exported from the package's public entry
 * points — only route-level tests should reach in.
 */
export function __setLinkedInClientForTests(builder: ClientOverride['build'] | null): void {
	clientOverride = builder === null ? null : { build: builder }
}

/**
 * Shared preamble: workspace-id header, membership check, credential fetch,
 * LinkedIn client construction. Every handler runs this before hitting the
 * verb-specific logic. Returns a tagged union so handlers can short-circuit
 * on the well-typed error path.
 *
 * When a fan-out MCP tool call reaches us (`ctx.identity` set at register-time
 * per linkedin-mcp-phase2-technical-spec.md §2), the credential is pinned to
 * that identity's own `integrations` row — NOT the calling actor's row and NOT
 * the workspace's oldest-connected row. Without this, `linkedin-{acc}-{identity}__*`
 * fan-out tool names are cosmetic: two connected humans in one workspace both
 * fall through to `getIntegrationCredential`'s deterministic "oldest active
 * wins", so every tool sends as the oldest connected human regardless of what
 * the tool name promised. The legacy REST routes have no identity and keep the
 * actor-scoped fallback so a Sales Rep loop that never received a fan-out MCP
 * row still resolves the workspace's connected identity.
 */
/**
 * Failures of the Keychain read that must reach the caller as themselves: a
 * denied scope, an undone or pending credential, a KMS problem. Anything else
 * thrown by the read is the stored blob failing to decrypt (a key rotation) and
 * keeps its CREDENTIAL_REVOKED shape.
 */
function isKeychainReadError(err: unknown): boolean {
	return (
		err instanceof ScopeDeniedError ||
		err instanceof CredentialNotFoundError ||
		err instanceof CredentialUndoneError ||
		err instanceof CredentialPendingError ||
		err instanceof CredentialUnavailableError ||
		err instanceof KmsDecryptError ||
		err instanceof KmsConfigError
	)
}

/** Host the Unipile client calls, for the audit row. Undefined when unconfigured. */
function unipileHost(): string | undefined {
	try {
		return new URL(process.env.UNIPILE_BASE_URL ?? '').host
	} catch {
		return undefined
	}
}

type Preamble =
	| { ok: true; workspaceId: string; actorId: string; credentials: StoredLinkedInCredentials }
	| { ok: false; error: LinkedInIntegrationError }

export async function preamble(
	db: Database,
	actorId: string,
	workspaceId: string,
	options: { identity?: LinkedInMcpInstanceConfig } = {},
): Promise<Preamble> {
	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return {
			ok: false,
			error: new LinkedInIntegrationError(
				'CREDENTIAL_NOT_CONNECTED',
				'Actor is not a member of the requested workspace',
			),
		}
	}
	let row: Awaited<ReturnType<typeof findIntegrationRow>> = null
	if (options.identity) {
		// P3-C · Per-call gate: load the identity's own row UNFILTERED by status
		// (P3-G filtered on active), so a row present-but-revoked lands here and
		// is separable from a row that never existed. `integrations.status` is
		// the truth (tech principles doc core principle 3); the in-process
		// registry is a performance cache and may not have caught up yet — the
		// gate below fails closed even if the DELETE hook has not run.
		const [byId] = await db
			.select()
			.from(integrations)
			.where(
				and(
					eq(integrations.id, options.identity.integrationId),
					eq(integrations.workspaceId, workspaceId),
					eq(integrations.provider, PROVIDER),
				),
			)
			.limit(1)
		row = byId ?? null
	} else {
		// `fallbackToAnyActor`: an agent has no LinkedIn connection of its own and
		// never will — it does not go through the connect flow — so a strict
		// actor-scoped read makes the credential unreachable from the MCP tools
		// that exist to use it. A human connects; every agent in the workspace can
		// send, exactly as they can with Gmail or Slack.
		row = await findIntegrationRow(db, workspaceId, PROVIDER, actorId, {
			fallbackToAnyActor: true,
		})
	}
	if (options.identity && (!row || row.status !== INTEGRATION_STATUS_ACTIVE)) {
		// The fan-out MCP instance was registered against this integrationId, so
		// a missing row means the integration was deleted, and a non-active row
		// means the user (or a workspace admin) disconnected. Either way the
		// answer to "can we call Unipile?" is no, and it is not the shape of a
		// retry — the row status only changes on a user action.
		return {
			ok: false,
			error: new LinkedInIntegrationError(
				'INTEGRATION_DISCONNECTED',
				`LinkedIn identity ${options.identity.identitySlug} has been disconnected in Maskin. Reconnect at Settings > Integrations to resume.`,
			),
		}
	}
	if (!row) {
		return {
			ok: false,
			error: new LinkedInIntegrationError(
				'CREDENTIAL_NOT_CONNECTED',
				'No LinkedIn account is connected in this workspace. Connect one at Settings > Integrations.',
			),
		}
	}
	if (row.actorId && row.actorId !== actorId) {
		// Whose LinkedIn a message went out as is the first thing anyone will
		// ask after an agent sends something unexpected. Record it.
		logger.info('LinkedIn call using another actor’s connected identity', {
			workspaceId,
			callerActorId: actorId,
			identityActorId: row.actorId,
			integrationId: row.id,
		})
	}
	let parsed: StoredLinkedInCredentials
	try {
		// The only place the value is read. Scope-checked and written to
		// credential_access_log by getCredential; the caller is the real,
		// membership-checked actor. These routes carry no session header, so the
		// session is null.
		const credential = await getCredential(
			db,
			workspaceId,
			row.id,
			readContextFor(actorId, unipileHost()),
		)
		parsed = JSON.parse(credential.value) as StoredLinkedInCredentials
	} catch (err) {
		if (isKeychainReadError(err)) throw err
		return {
			ok: false,
			error: new LinkedInIntegrationError(
				'CREDENTIAL_REVOKED',
				'Stored LinkedIn credentials could not be decrypted',
				{ cause: err },
			),
		}
	}
	if (!parsed.account_id) {
		return {
			ok: false,
			error: new LinkedInIntegrationError(
				'CREDENTIAL_NOT_CONNECTED',
				'Stored LinkedIn credentials are missing account_id',
			),
		}
	}
	// A mismatch here means a reconnect minted a new Unipile account after this
	// MCP instance was registered — send it and we send as the wrong account.
	// Fail closed with CREDENTIAL_NOT_CONNECTED; re-enumeration is left to the
	// unipile.account.updated webhook path per spec §1.4.
	if (options.identity && parsed.account_id !== options.identity.unipileAccountId) {
		logger.warn('LinkedIn identity account_id drifted from registered instance', {
			workspaceId,
			integrationId: row.id,
			registeredUnipileAccountId: options.identity.unipileAccountId,
			currentAccountId: parsed.account_id,
			identitySlug: options.identity.identitySlug,
		})
		return {
			ok: false,
			error: new LinkedInIntegrationError(
				'CREDENTIAL_NOT_CONNECTED',
				`LinkedIn identity ${options.identity.identitySlug} has been reconnected under a new account. Reconnect the MCP instance to resume.`,
			),
		}
	}
	if (isAccountStatusRevoked(parsed.account_status)) {
		await markIntegrationRevoked(db, row.id, workspaceId, row.actorId ?? actorId)
		return {
			ok: false,
			error: new LinkedInIntegrationError(
				'CREDENTIAL_REVOKED',
				`LinkedIn account status is ${parsed.account_status}. Reconnect to continue.`,
			),
		}
	}
	return { ok: true, workspaceId, actorId, credentials: parsed }
}

/**
 * Flip a credential to `revoked` after LinkedIn reports the LinkedIn account is
 * no longer usable, and record it in the audit log.
 *
 * The status write and its `events` row go in one transaction. A status change
 * that leaves no event is invisible twice over: nothing in the audit trail
 * explains why a working integration stopped working, and the SSE feed never
 * fires, so every open Settings tab keeps rendering the credential as active
 * until something else happens to invalidate the cache. `workspaceId` and
 * `actorId` are passed in rather than re-queried because the caller has just
 * read the row.
 *
 * Best-effort by design: this runs on the failure path of a call the caller is
 * already about to fail, so a bookkeeping error here must not mask the
 * CREDENTIAL_REVOKED the caller actually needs to see.
 */
async function markIntegrationRevoked(
	db: Database,
	integrationId: string,
	workspaceId: string,
	actorId: string,
): Promise<void> {
	try {
		await db.transaction(async (tx) => {
			await tx
				.update(integrations)
				.set({ status: 'revoked' })
				.where(eq(integrations.id, integrationId))
			await recordEvent(tx, {
				workspaceId,
				actorId,
				action: 'updated',
				entityType: 'integration',
				entityId: integrationId,
				data: { provider: 'linkedin-unipile', status: 'revoked' },
			})
		})
	} catch (err) {
		logger.warn('Failed to flip integration status to revoked', {
			integrationId,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

/**
 * Wrap a LinkedIn call in the retry policy for its error class. Retries only
 * `RATE_LIMITED_LINKEDIN` and `LINKEDIN_UNAVAILABLE`; everything else is
 * terminal at the first classification. Backoff is exponential with jitter
 * as configured per class in errors.ts.
 *
 * `mutating` marks a call that sends a LinkedIn message. A 5xx/timeout on a
 * send is NOT safe to replay: LinkedIn may already have handed the message to
 * LinkedIn and failed only on the way back, so a retry inside the single
 * idempotency claim delivers the message twice with the caller seeing one
 * success. 429 stays retryable either way — a rate-limited request is
 * rejected before execution, so replaying it cannot duplicate anything.
 */
export async function callLinkedInWithRetry<T>(
	call: () => Promise<{ status: number; body: unknown; headers: Record<string, string> }>,
	opts: { mutating?: boolean } = {},
): Promise<{ status: number; body: T; headers: Record<string, string> }> {
	let lastAttemptError: LinkedInIntegrationError | null = null
	for (let attempt = 0; ; attempt++) {
		const result = await call()
		const code = classifyLinkedInResponse(result.status, result.body)
		if (code === null) {
			return { status: result.status, body: result.body as T, headers: result.headers }
		}
		if (code === 'INVALID_INPUT' && result.status === 413) {
			// Too large even as multipart: nothing was posted, so say what to change.
			throw new LinkedInIntegrationError(
				code,
				'LinkedIn refused the post because its files are too large to send in one request. Nothing was posted. Try fewer or smaller images.',
				{
					httpStatus: 413,
					upstreamStatus: 413,
					upstreamReason: redactedUpstreamReason(result.body),
				},
			)
		}
		if (code === 'INVALID_INPUT') {
			// Every upstream 4xx without a class of its own, and every 501, lands here. Keep the
			// upstream status and a redacted reason so the next failure says which one it was.
			const upstreamReason = redactedUpstreamReason(result.body)
			throw new LinkedInIntegrationError(
				code,
				`LinkedIn rejected the request with HTTP ${result.status}${upstreamReason ? `: ${upstreamReason}` : ' and gave no reason'}`,
				{ httpStatus: result.status, upstreamStatus: result.status, upstreamReason },
			)
		}
		const message = extractUpstreamMessage(result.body, code)
		lastAttemptError = new LinkedInIntegrationError(code, message, { httpStatus: result.status })
		const replaySafe = !opts.mutating || code === 'RATE_LIMITED_LINKEDIN'
		// 501 lands in the 5xx band and so classifies as LINKEDIN_UNAVAILABLE,
		// but "not implemented" is a permanent statement about the route, not a
		// transient outage. Retrying it burns three attempts and ~9s of backoff
		// to arrive at the same answer, and buries the one useful thing in the
		// response — which endpoint to call instead — under a retry storm.
		const permanent = result.status === 501
		const policy = replaySafe && !permanent ? RETRY_POLICY_BY_CODE[code] : null
		if (!policy || attempt + 1 >= policy.maxAttempts) {
			throw lastAttemptError
		}
		// A silent retry loop makes a duplicate undiagnosable after the fact.
		logger.warn('linkedin-unipile: retrying upstream call', {
			code,
			attempt: attempt + 1,
			maxAttempts: policy.maxAttempts,
		})
		await delay(computeBackoffMs(policy, attempt))
	}
}

/**
 * R11-C · 403 safety-net for page-scoped Unipile calls (spec §1.4 last
 * paragraph). Wraps a single page-scoped upstream call for an instance
 * described by `cfg`; if the response classifies as `PAGE_ADMIN_REVOKED`,
 * we
 *
 *   1. Deregister exactly THAT instance from the shared MCP registry
 *      (`registry.deregisterLinkedInMcpInstance(cfg)`) so future MCP tool
 *      listings do not attach a tool that will 403 again.
 *   2. Enqueue an `account.reconnect`-style re-enumeration for the
 *      credential (`webhook.handleUnipileAccountReconnect`), so the loop
 *      sees the full new identity set on the next call. In practice
 *      "enqueue" is an inline `await` — the safety-net is documented as
 *      inline await, NOT a background job. Failures on the re-enum are
 *      logged and swallowed: the original 403 must still surface.
 *   3. Throw `PageAdminRevokedError` so the agent loop learns of the
 *      change on the current call as well.
 *
 * Non-403 outcomes pass through unchanged — this wrapper is composable
 * on top of `callLinkedInWithRetry` for callers that want both the retry
 * behaviour AND the safety-net.
 *
 * `cfg` is the per-instance `LinkedInMcpInstanceConfig` R11-A threads
 * through to each per-identity handler. Once fan-out registration is
 * live, every page-scoped operation runs from a handler that already has
 * `cfg` in scope; before then, this wrapper is unused by the shipped
 * operations and only exercised by the R11-C tests.
 */
export async function withPageAdminRevokeSafetyNet<T>(
	db: Database,
	cfg: LinkedInMcpInstanceConfig,
	call: () => Promise<{ status: number; body: unknown; headers: Record<string, string> }>,
): Promise<{ status: number; body: T; headers: Record<string, string> }> {
	const result = await call()
	if (result.status !== 403) {
		return { status: result.status, body: result.body as T, headers: result.headers }
	}
	const code = classifyLinkedInResponse(result.status, result.body)
	if (code !== 'PAGE_ADMIN_REVOKED') {
		// Some other 403 (invite-quota-exceeded, etc.) — leave to the
		// caller's normal error path; the safety-net only fires on the
		// specific class it exists for.
		return { status: result.status, body: result.body as T, headers: result.headers }
	}

	// (1) Deregister the affected instance. Sync + returns bool; the
	// registry-level operation is a Map mutation, so there is nothing to
	// fail here that we could recover from mid-loop.
	const removed = deregisterLinkedInMcpInstance(cfg)
	if (!removed) {
		logger.info('linkedin-unipile 403 safety-net: instance was already deregistered', {
			integrationId: cfg.integrationId,
			identitySlug: cfg.identitySlug,
		})
	}

	// (2) Enqueue re-enumeration. Best-effort: an enumeration failure here
	// must NOT mask the 403 the agent loop needs to see. Errors are logged
	// inside handleUnipileAccountReconnect / reEnumerateAndSyncLinkedInInstances,
	// so we only guard the top-level call.
	//
	// (2a) P3-B: if the re-enumeration leaves this credential with NO usable
	// identities upstream (personal profile + every admined page revoked), the
	// Unipile account is orphaned — call `deleteAccount` best-effort to close
	// the recurring-cost leak, same semantics as the `preDisconnect` hook.
	// Deliberately conditional on a zero-identity post-diff, NOT on every
	// PAGE_ADMIN_REVOKED — a single revoked page leaves the personal identity
	// (and any sibling pages) still valid, so deleting the whole Unipile
	// account there would kill the messaging surface too. See PR body's
	// "R11-C interpretation" risk note.
	try {
		const client = buildLinkedInClientForWebhook()
		const summary = await handleUnipileAccountReconnect(db, client, cfg.unipileAccountId)
		// Only delete when EVERY applied row (a) succeeded on the diff (no
		// `error`), AND (b) reports zero surviving identities (registered +
		// unchanged both empty). An enumeration failure or a skipped row
		// (no unipile_acc_slug) means we can't confirm the account is orphaned — leaving
		// it in place is the safe direction. This is the "conditional" reading
		// of the P3-B "R11-C PAGE_ADMIN_REVOKED calls deleteAccount" AC (see
		// PR body's "R11-C interpretation" risk note).
		const canConfirmOrphan =
			summary.appliedTo.length > 0 &&
			summary.appliedTo.every((row) => {
				if ('error' in row.diff) return false
				return row.diff.registered.length + row.diff.unchanged.length === 0
			})
		if (canConfirmOrphan) {
			await deleteUnipileAccountBestEffort(client, cfg.unipileAccountId, {
				integrationId: cfg.integrationId,
				workspaceId: cfg.workspaceId,
				reason: 'disconnect',
			})
		}
	} catch (err) {
		logger.warn('linkedin-unipile 403 safety-net: re-enumeration failed', {
			integrationId: cfg.integrationId,
			error: err instanceof Error ? err.message : String(err),
		})
	}

	// (3) Surface the 403 to the caller. The registered `cause` carries the
	// original Unipile body so it stays diagnosable in Sentry / logs.
	throw new PageAdminRevokedError(result.body)
}

function extractUpstreamMessage(body: unknown, code: string): string {
	if (body && typeof body === 'object') {
		const rec = body as Record<string, unknown>
		if (typeof rec.message === 'string' && rec.message.length > 0) return rec.message
		if (typeof rec.error === 'string' && rec.error.length > 0) return rec.error
		const detail = rec.detail
		if (typeof detail === 'string' && detail.length > 0) return detail
	}
	return `LinkedIn responded with ${code}`
}

/**
 * Sentinel `status` for a claim row whose work is still running. Real
 * responses are persisted with the HTTP status they carried (200), so 0 is
 * unambiguous and needs no extra column.
 */
const IN_FLIGHT_STATUS = 0
const COMPLETED_STATUS = 200

/**
 * How long a claim row may sit in-flight before another request may take it
 * over. A send is bounded well under this: `callLinkedInWithRetry` caps at 3
 * attempts with a 30s backoff ceiling, so the worst realistic case is ~1
 * minute. A row still claimed after five minutes therefore means the original
 * process died between claiming and recording, and the key would otherwise be
 * poisoned until the nightly purge.
 */
const IN_FLIGHT_CLAIM_TTL_MS = 5 * 60 * 1000

/**
 * Idempotency dedup path (spec §5). Callers pass an `idempotency_key` scoped
 * to their draft/contact; the server prefixes it with the provider name, the
 * actor id, and the verb so keys never collide across actors, providers, or
 * operations.
 *
 * The verb is part of the key on purpose. `buildLinkedinAutosendIdempotencyKey`
 * mints `{contact_id}:{draft_id}`, and the same (contact, draft) pair recurs
 * across a send and a later reply — with a verb-blind key the reply would
 * replay the send's stored response, report success, and never be delivered.
 *
 * CLAIM BEFORE WORK. The row is inserted *before* `run()` executes, not after.
 * The natural ordering — SELECT, run, INSERT — is check-then-act: two
 * concurrent calls with the same key both miss the SELECT, both perform the
 * side effect, and the one that loses the primary-key race reports
 * `replayed: true` having already sent a second LinkedIn message. Since the
 * whole point of the ledger is that a send happens at most once, the claim has
 * to be what serialises the callers, and the primary key is what makes the
 * claim atomic.
 *
 * Three outcomes on a duplicate:
 *   - winner finished → replay its stored response.
 *   - winner still in flight → surface a retryable error. We must not run,
 *     because that is the duplicate send this function exists to prevent.
 *   - winner's claim is older than the TTL → take it over (guarded by a
 *     conditional UPDATE, so two simultaneous takeovers can't both win).
 */
async function withIdempotency<T extends Record<string, unknown>>(opts: {
	db: Database
	actorId: string
	callerKey: string
	method: string
	path: string
	run: () => Promise<T>
}): Promise<T & { replayed: boolean }> {
	const scopedKey = `${IDEMPOTENCY_SCOPE_PREFIX}${opts.actorId}:${opts.method}:${opts.path}:${opts.callerKey}`

	let claimed = false
	try {
		await opts.db.insert(idempotencyRecords).values({
			key: scopedKey,
			actorId: opts.actorId,
			method: opts.method,
			path: opts.path,
			status: IN_FLIGHT_STATUS,
			response: {},
		})
		claimed = true
	} catch (err) {
		if (!isPrimaryKeyViolation(err)) throw err
	}

	if (!claimed) {
		const [winner] = await opts.db
			.select()
			.from(idempotencyRecords)
			.where(eq(idempotencyRecords.key, scopedKey))
			.limit(1)

		// Gone between the failed insert and this read — purged, or the owner
		// released it after a failure. Treat as retryable rather than racing again.
		if (!winner) {
			throw new LinkedInIntegrationError(
				'LINKEDIN_UNAVAILABLE',
				'Idempotency claim vanished mid-flight. Retry the request.',
			)
		}

		if (winner.status !== IN_FLIGHT_STATUS) {
			return replayResponse<T>(winner.response)
		}

		const staleCutoff = new Date(Date.now() - IN_FLIGHT_CLAIM_TTL_MS)
		const takenOver = await opts.db
			.update(idempotencyRecords)
			.set({ createdAt: new Date() })
			.where(
				and(
					eq(idempotencyRecords.key, scopedKey),
					eq(idempotencyRecords.status, IN_FLIGHT_STATUS),
					lt(idempotencyRecords.createdAt, staleCutoff),
				),
			)
			.returning({ key: idempotencyRecords.key })

		if (takenOver.length === 0) {
			// Another request holds a live claim. Refusing here is the entire
			// point: proceeding would send the message a second time.
			throw new LinkedInIntegrationError(
				'LINKEDIN_UNAVAILABLE',
				'A request with this idempotency key is already in flight. Retry shortly.',
			)
		}
		logger.warn('Took over a stale LinkedIn idempotency claim', {
			actorId: opts.actorId,
			method: opts.method,
			path: opts.path,
		})
	}

	let fresh: T
	try {
		fresh = await opts.run()
	} catch (err) {
		// Release the claim so a retry isn't blocked by work that never
		// produced a side effect to dedup. Best-effort: if this fails the row
		// simply ages out via the TTL above.
		try {
			await opts.db.delete(idempotencyRecords).where(eq(idempotencyRecords.key, scopedKey))
		} catch (releaseErr) {
			logger.warn('Failed to release LinkedIn idempotency claim after an error', {
				actorId: opts.actorId,
				error: releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
			})
		}
		throw err
	}

	try {
		await opts.db
			.update(idempotencyRecords)
			.set({ status: 200, response: fresh, createdAt: new Date() })
			.where(eq(idempotencyRecords.key, scopedKey))
	} catch (err) {
		// The side effect already happened. Do NOT rethrow — that would hand
		// the caller a failure for work that succeeded and invite a retry that
		// re-sends. The claim row stays in-flight and blocks duplicates until
		// it ages out, which is the safe direction to fail.
		logger.error('LinkedIn send succeeded but its idempotency record was not persisted', {
			actorId: opts.actorId,
			method: opts.method,
			path: opts.path,
			error: err instanceof Error ? err.message : String(err),
		})
	}
	return { ...(fresh as object), replayed: false } as T & { replayed: boolean }
}

function replayResponse<T extends Record<string, unknown>>(
	stored: unknown,
): T & { replayed: boolean } {
	const body = (stored && typeof stored === 'object' ? stored : {}) as T
	return { ...(body as object), replayed: true } as T & { replayed: boolean }
}

/**
 * Postgres primary-key / unique-index violation detection. The postgres-js
 * driver surfaces `err.code === '23505'` (SQLSTATE for unique_violation);
 * drizzle re-throws that error object unchanged. We only need the SQLSTATE
 * check — the constraint name isn't stable across environments.
 */
function isPrimaryKeyViolation(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false
	const rec = err as Record<string, unknown>
	if (rec.code === '23505') return true
	const cause = rec.cause as Record<string, unknown> | undefined
	if (cause && cause.code === '23505') return true
	return false
}

/**
 * LinkedIn v2 send responses, per the reference pages:
 *   - start-chat  POST /v2/{account}/inboxes/{inbox}/chats/send → { object: 'ChatStarted', chat_id, message_id }
 *   - in-chat     POST /v2/{account}/chats/{id}/messages/send → { object: 'MessageSent', message_id }
 *
 * `message_id` is documented as `string | string[] | null` — an array when
 * attachments go out as separate messages, null when no message was sent.
 */
function normalizeSendResponse(body: LinkedInSendMessageResponse | Record<string, unknown>): {
	message_id: string
	chat_id?: string
	sent_at: string
} {
	const rec = body as Record<string, unknown>
	const inner =
		rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : rec
	const raw = inner.message_id ?? inner.id
	const messageId =
		typeof raw === 'string' ? raw : Array.isArray(raw) && typeof raw[0] === 'string' ? raw[0] : ''
	const chatId = typeof inner.chat_id === 'string' ? inner.chat_id : undefined
	const sentAt = typeof inner.sent_at === 'string' ? inner.sent_at : new Date().toISOString()

	if (!messageId) {
		// We got here on a 2xx: LinkedIn ACCEPTED the message. Throwing a
		// retryable error here would release the idempotency claim and let the
		// caller send a SECOND copy — the duplicate-outreach pattern that gets
		// LinkedIn accounts restricted. An unreadable id is a success we cannot
		// fully describe, not a failure: report it, and log loudly enough that
		// a real envelope drift is diagnosable.
		logger.error('linkedin-unipile send: 2xx with no readable message id', {
			responseKeys: Object.keys(inner),
		})
	}
	return { message_id: messageId, sent_at: sentAt, ...(chatId ? { chat_id: chatId } : {}) }
}

/**
 * A single chat in a v2 `GET /v2/{account}/chats` response. Field names are
 * from the v2 reference — v1's `thread_id`/`attendees` are gone: the id is
 * `id`, the timestamp is `last_message_timestamp`, and booleans are `is_*`.
 * Unknown keys pass through so a LinkedIn addition can't fail the parse.
 */
const V2ChatSchema = z
	.object({
		id: z.string(),
		name: z.string().optional(),
		user_id: z.string().optional(),
		last_message_timestamp: z.string().optional(),
		unread_count: z.number().optional(),
		last_message: z.object({ text: z.string().optional() }).passthrough().nullish(),
	})
	.passthrough()

/**
 * Map v2 wire chats onto the MCP-facing conversation shape. The MCP contract
 * (`thread_id`, `participants`, …) is deliberately unchanged — agents see the
 * same fields; only the translation from the wire moved to v2.
 *
 * `participants` is populated from `user_id`, which v2 sets on 1-to-1 chats
 * only. Group chats carry `participants_count` but no member list on this
 * endpoint, so they map to an empty array rather than a fabricated one.
 */
function normalizeListResponse(body: LinkedInListConversationsResponse | Record<string, unknown>): {
	conversations: LinkedInConversation[]
	next_cursor?: string
} {
	const rec = body as Record<string, unknown>
	// v2 nests the page under `data`. `conversations`/`items` are kept as
	// tolerated aliases only so a tenant on an older build doesn't hard-fail.
	const arr = Array.isArray(rec.data)
		? rec.data
		: Array.isArray(rec.items)
			? rec.items
			: Array.isArray(rec.conversations)
				? rec.conversations
				: null

	if (arr === null) {
		// A read has no side effect, so failing loudly is safe — and far better
		// than handing an agent an empty inbox it will report as "no messages".
		logger.error('linkedin-unipile list: no conversation array in response', {
			responseKeys: Object.keys(rec),
		})
		throw new LinkedInIntegrationError(
			'LINKEDIN_UNAVAILABLE',
			'LinkedIn conversation list had an unrecognised shape',
		)
	}

	const conversations: LinkedInConversation[] = []
	let skipped = 0
	for (const item of arr) {
		const parsed = V2ChatSchema.safeParse(item)
		if (!parsed.success) {
			skipped++
			continue
		}
		const chat = parsed.data
		conversations.push({
			thread_id: chat.id,
			participants: chat.user_id
				? [{ recipient_urn: chat.user_id, display_name: chat.name ?? '' }]
				: [],
			last_message_at: chat.last_message_timestamp ?? '',
			unread_count: chat.unread_count ?? 0,
			preview: chat.last_message?.text ?? '',
		})
	}
	if (skipped > 0) {
		// Dropping silently would look like a short page to the caller.
		logger.warn('linkedin-unipile list: dropped unparseable chats', {
			skipped,
			total: arr.length,
		})
	}

	const nextCursor =
		typeof rec.next_cursor === 'string'
			? rec.next_cursor
			: typeof rec.cursor === 'string'
				? rec.cursor
				: undefined
	return nextCursor ? { conversations, next_cursor: nextCursor } : { conversations }
}

/**
 * Pull the page array out of a v2 read response, or throw.
 *
 * Shared by every paged read below. A read has no side effect, so failing
 * loudly on an unrecognised shape is safe — and far better than returning an
 * empty array, which an agent reports as "you have no connections" rather than
 * "the call did not work". This is the same reasoning as
 * `normalizeListResponse`, factored out so the four newer reads cannot drift
 * from it.
 */
function readPage(body: unknown, what: string): { items: unknown[]; nextCursor?: string } {
	const rec = (body ?? {}) as Record<string, unknown>
	if (!Array.isArray(rec.data)) {
		logger.error(`linkedin-unipile ${what}: no data array in response`, {
			responseKeys: Object.keys(rec),
		})
		throw new LinkedInIntegrationError(
			'LINKEDIN_UNAVAILABLE',
			`LinkedIn ${what} response had an unrecognised shape`,
		)
	}
	const nextCursor = typeof rec.next_cursor === 'string' ? rec.next_cursor : undefined
	return { items: rec.data, nextCursor }
}

/** MCP-facing message shape. Ours, not LinkedIn's — see `LinkedInConversation`. */
export type LinkedInMessage = {
	message_id: string
	text: string
	sent_at: string
	sender_urn: string
	/** True when the connected account sent it — lets an agent tell sides apart. */
	from_me: boolean
}

const V2MessageSchema = z
	.object({
		id: z.string(),
		text: z.string().nullish(),
		timestamp: z.string().optional(),
		sender_id: z.string().optional(),
		is_sender: z.union([z.boolean(), z.number()]).optional(),
	})
	.passthrough()

function normalizeMessages(body: unknown): {
	messages: LinkedInMessage[]
	next_cursor?: string
} {
	const { items, nextCursor } = readPage(body, 'messages')
	const messages: LinkedInMessage[] = []
	let skipped = 0
	for (const item of items) {
		const parsed = V2MessageSchema.safeParse(item)
		if (!parsed.success) {
			skipped++
			continue
		}
		const m = parsed.data
		messages.push({
			message_id: m.id,
			text: m.text ?? '',
			sent_at: m.timestamp ?? '',
			sender_urn: m.sender_id ?? '',
			// v2 sends `is_sender` as 0/1 on some payloads and a boolean on
			// others; Boolean() reads both the same way.
			from_me: Boolean(m.is_sender),
		})
	}
	if (skipped > 0) {
		logger.warn('linkedin-unipile messages: dropped unparseable rows', {
			skipped,
			total: items.length,
		})
	}
	return nextCursor ? { messages, next_cursor: nextCursor } : { messages }
}

/** MCP-facing person shape, shared by connections / search / profile. */
export type LinkedInPerson = {
	/** Pass as `recipient_urn` to linkedin_send_message. */
	recipient_urn: string
	name: string
	headline: string
	profile_url: string
	/** "janedoe" — the handle in a linkedin.com/in/<handle> URL. */
	public_identifier: string
	/**
	 * FIRST_DEGREE / SECOND_DEGREE / THIRD_DEGREE where the provider says so.
	 * Empty for connections (always first-degree by definition). Matters
	 * because a non-connection usually cannot be DM'd without an invitation.
	 */
	network_distance: string
	location: string
}

const V2PersonSchema = z
	.object({
		id: z.string().optional(),
		display_name: z.string().optional(),
		first_name: z.string().optional(),
		last_name: z.string().optional(),
		headline: z.string().nullish(),
		description: z.string().nullish(),
		profile_url: z.string().nullish(),
		public_identifier: z.string().nullish(),
		network_distance: z.string().nullish(),
		location: z.string().nullish(),
		// v2 moved the provider-specific fields under `specifics` — the profile
		// endpoint answers `specifics.network_distance`, while the search
		// endpoint still answers `network_distance` top-level. Read both.
		specifics: z.object({ network_distance: z.string().nullish() }).passthrough().nullish(),
	})
	.passthrough()

function toPerson(raw: unknown): LinkedInPerson | null {
	const parsed = V2PersonSchema.safeParse(raw)
	if (!parsed.success) return null
	const p = parsed.data
	// No id means nothing can be done with the row — it cannot be messaged and
	// cannot be looked up again, so it is dropped rather than half-populated.
	const id = p.id
	if (!id) return null
	const name =
		p.display_name?.trim() || [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || ''
	return {
		recipient_urn: id,
		name,
		// `headline` on a search result, `description` on a relation/profile —
		// same idea under two names depending on which endpoint answered.
		headline: p.headline ?? p.description ?? '',
		profile_url: p.profile_url ?? '',
		public_identifier: p.public_identifier ?? '',
		// Top-level on a search result; nested under `specifics` on a v2
		// profile. Prefer top-level so the search path is unchanged.
		network_distance: p.network_distance ?? p.specifics?.network_distance ?? '',
		location: p.location ?? '',
	}
}

/** One job from a profile's experience section. */
export type LinkedInPosition = {
	company: string
	title: string
	/** ISO date: YYYY-MM-DD, or YYYY-MM / YYYY when LinkedIn only gave that much. */
	start: string | null
	/** Same format as start. Null while the role is current. */
	end: string | null
	/** True when LinkedIn gave no end date, i.e. the person still holds the role. */
	current: boolean
}

/**
 * get_profile result. The base fields are always present; `experience` only
 * when the caller asked for it and LinkedIn answered. `experience_unavailable`
 * is set instead when the section pull was throttled, rejected or came back
 * without the section, so an empty `experience` array only ever means "no
 * jobs listed".
 */
export type LinkedInProfile = LinkedInPerson & {
	experience?: LinkedInPosition[]
	experience_unavailable?: true
}

/** Unipile v2 `with_sections` value for the experience section. */
const EXPERIENCE_SECTION = 'linkedin_experience'

/**
 * Unipile v2 answers experience dates as MM/DD/YYYY. Convert to ISO, keeping
 * whatever precision LinkedIn gave (MM/YYYY and YYYY show up on older roles).
 * Null when the value is not a date we recognise.
 */
function toIsoDate(raw: unknown): string | null {
	if (typeof raw !== 'string') return null
	const value = raw.trim()
	const full = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value)
	if (full) return `${full[3]}-${full[1]}-${full[2]}`
	const monthYear = /^(\d{2})\/(\d{4})$/.exec(value)
	if (monthYear) return `${monthYear[2]}-${monthYear[1]}`
	if (/^\d{4}$/.test(value)) return value
	return null
}

/**
 * Map `specifics.experience` of a v2 profile. Returns null when the section is
 * not an array at all (the pull did not deliver it), so the caller can flag it
 * as unavailable instead of reporting a person with no jobs.
 */
function toExperience(raw: unknown): LinkedInPosition[] | null {
	const specifics = (raw as { specifics?: { experience?: unknown } } | null)?.specifics
	const entries = specifics?.experience
	if (!Array.isArray(entries)) return null
	const positions: LinkedInPosition[] = []
	for (const entry of entries) {
		if (!entry || typeof entry !== 'object') continue
		const e = entry as Record<string, unknown>
		// v2 nests the company as an object with a name; tolerate a bare string.
		const co = e.company
		const coName = typeof co === 'object' && co !== null ? (co as { name?: unknown }).name : co
		const company = typeof coName === 'string' ? coName : ''
		const title = typeof e.job_title === 'string' ? e.job_title : ''
		if (!company && !title) continue
		const hasEnd = typeof e.ended_on === 'string' && e.ended_on.trim() !== ''
		positions.push({
			company,
			title,
			start: toIsoDate(e.started_on),
			end: toIsoDate(e.ended_on),
			current: !hasEnd,
		})
	}
	return positions
}

function parsePeoplePage(
	body: unknown,
	what: string,
	/** Relations nest the person under `user`; search returns it flat. */
	unwrap?: (item: unknown) => unknown,
): { people: LinkedInPerson[]; next_cursor?: string; dropped: number } {
	const { items, nextCursor } = readPage(body, what)
	const people: LinkedInPerson[] = []
	let skipped = 0
	for (const item of items) {
		const person = toPerson(unwrap ? unwrap(item) : item)
		if (!person) {
			skipped++
			continue
		}
		people.push(person)
	}
	if (skipped > 0) {
		logger.warn(`linkedin-unipile ${what}: dropped unparseable rows`, {
			skipped,
			total: items.length,
		})
	}
	return nextCursor
		? { people, next_cursor: nextCursor, dropped: skipped }
		: { people, dropped: skipped }
}

function normalizePeople(
	body: unknown,
	what: string,
	unwrap?: (item: unknown) => unknown,
): { people: LinkedInPerson[]; next_cursor?: string } {
	const { dropped: _dropped, ...page } = parsePeoplePage(body, what, unwrap)
	return page
}

type SendPayload = {
	recipient_urn: string
	body: string
	idempotency_key: string
}
type ReplyPayload = {
	thread_id: string
	body: string
	idempotency_key: string
	/** True when the key was derived from in_reply_to_message_id, false on the legacy path. */
	derived_key: boolean
}

const IDEMPOTENCY_KEY_MAX = 128

/**
 * A body of only spaces or line breaks passes the length check but reaches the person as a blank
 * bubble. Every send and reply, an approved draft's included, goes through the two validators
 * below, so this is refused once, before LinkedIn is called.
 */
const BLANK_BODY_MESSAGE =
	'body is blank: it has no text besides spaces or line breaks. Nothing was sent.'

/**
 * What a caller gets for passing raw `attachments` to `send_message`. Files on messages are
 * retired (2026-11-27, task e8c8277a), so there is no route for a file to go out at all.
 */
export const ATTACHMENTS_REFUSED_MESSAGE =
	'send_message does not take attachments, and files on LinkedIn messages are no longer sent. Send the text on its own.'

function validateSendPayload(input: {
	recipient_urn?: unknown
	body?: unknown
	idempotency_key?: unknown
	attachments?: unknown
}): { ok: true; payload: SendPayload } | { ok: false; error: string } {
	if (input.attachments !== undefined) {
		return { ok: false, error: ATTACHMENTS_REFUSED_MESSAGE }
	}
	if (typeof input.recipient_urn !== 'string' || input.recipient_urn.length === 0) {
		return { ok: false, error: 'recipient_urn is required' }
	}
	if (typeof input.body !== 'string' || input.body.length === 0 || input.body.length > 8000) {
		return { ok: false, error: 'body must be a non-empty string, max 8000 chars' }
	}
	if (input.body.trim().length === 0) return { ok: false, error: BLANK_BODY_MESSAGE }
	if (
		typeof input.idempotency_key !== 'string' ||
		input.idempotency_key.length === 0 ||
		input.idempotency_key.length > 128
	) {
		return { ok: false, error: 'idempotency_key must be a non-empty string, max 128 chars' }
	}
	return {
		ok: true,
		payload: {
			recipient_urn: input.recipient_urn,
			body: input.body,
			idempotency_key: input.idempotency_key,
		},
	}
}

/**
 * The slot a reply claims: one per inbound message in one chat. Short ids keep the plain
 * `inbound:<thread>:<message>` key, so a reply claimed before a deploy still collides after it.
 * Real chat ids (about 70 characters) and message ids (about 130) do not fit under the cap, so
 * they fall back to a sha256 of the same pair. The hash is a pure function of the two ids, so
 * the webhook path and the sweep path still land on the same key.
 */
export function deriveReplyKey(threadId: string, inReplyToMessageId: string): string {
	const plain = `inbound:${threadId}:${inReplyToMessageId}`
	if (plain.length < IDEMPOTENCY_KEY_MAX) return plain
	return `inbound:${createHash('sha256').update(`${threadId}:${inReplyToMessageId}`).digest('hex')}`
}

function validateReplyPayload(input: {
	thread_id?: unknown
	body?: unknown
	idempotency_key?: unknown
	in_reply_to_message_id?: unknown
}): { ok: true; payload: ReplyPayload } | { ok: false; error: string } {
	if (typeof input.thread_id !== 'string' || input.thread_id.length === 0) {
		return { ok: false, error: 'thread_id is required' }
	}
	if (typeof input.body !== 'string' || input.body.length === 0 || input.body.length > 8000) {
		return { ok: false, error: 'body must be a non-empty string, max 8000 chars' }
	}
	if (input.body.trim().length === 0) return { ok: false, error: BLANK_BODY_MESSAGE }
	// The key is built here, from the chat and the inbound message being
	// answered, so the webhook path and the sweep path claim the same slot no
	// matter what a prompt tells the agent. A supplied idempotency_key is
	// ignored when in_reply_to_message_id is present.
	if (input.in_reply_to_message_id !== undefined) {
		if (
			typeof input.in_reply_to_message_id !== 'string' ||
			input.in_reply_to_message_id.length === 0
		) {
			return { ok: false, error: 'in_reply_to_message_id must be a non-empty string' }
		}
		const derivedKey = deriveReplyKey(input.thread_id, input.in_reply_to_message_id)
		return {
			ok: true,
			payload: {
				thread_id: input.thread_id,
				body: input.body,
				idempotency_key: derivedKey,
				derived_key: true,
			},
		}
	}
	// Transitional: callers that predate in_reply_to_message_id keep supplying
	// their own key, so prompt edits and the deploy can land in either order.
	if (
		typeof input.idempotency_key !== 'string' ||
		input.idempotency_key.length === 0 ||
		input.idempotency_key.length > IDEMPOTENCY_KEY_MAX
	) {
		return {
			ok: false,
			error:
				'in_reply_to_message_id is required (legacy callers: idempotency_key, a non-empty string, max 128 chars)',
		}
	}
	return {
		ok: true,
		payload: {
			thread_id: input.thread_id,
			body: input.body,
			idempotency_key: input.idempotency_key,
			derived_key: false,
		},
	}
}

// ── Operations ────────────────────────────────────────────────────────────
// The three verbs, caller-agnostic. Each returns a plain object on success
// and throws a `LinkedInIntegrationError` on any terminal failure, so an HTTP
// caller can map `err.httpStatus` and an MCP caller can map `err.code` to the
// six-class taxonomy without either knowing about the other.

export interface LinkedInOperationContext {
	db: Database
	actorId: string
	workspaceId: string
	/**
	 * R11-A · fan-out identity for the caller of this operation. Set by the
	 * per-instance MCP tools registered via `registerLinkedInMcpInstance`
	 * (mcp-server.ts). Handlers pull `identity.identityUrn` from here and inject
	 * it on the Unipile wire (`poster_urn` / `commenter_urn` etc.) instead of
	 * accepting the URN as a per-call arg — that is what eliminates the
	 * cross-identity confusion gap-1 that R11 exists to close (see
	 * linkedin-mcp-phase2-technical-spec.md §2).
	 *
	 * Left OPTIONAL so the legacy REST routes in
	 * `routes/integrations-linkedin-unipile.ts` (send-message / reply /
	 * list-conversations) — which the shipped Growth workspace still calls
	 * before switching over — keep working with the pre-R11 default: the
	 * connected personal profile. When these REST routes retire (R11 follow-on)
	 * this will become required.
	 */
	identity?: LinkedInMcpInstanceConfig
	/**
	 * Where workspace files are read from, for a send that carries an approved file. Injected
	 * by the MCP route the way Slack's fan-out receives it; absent for callers that never
	 * send a file (the REST routes).
	 */
	storage?: StorageProvider
	/**
	 * Set by the MCP tools. Asked when a saved draft has no person's approval on it, before any
	 * release is logged. `mode` is the agent's send setting: at Draft (ask_first) a Check then do row
	 * is the owner's standing approval, so it returns true only when that row's result passed; at
	 * Full (always_allow) the rules can only tighten. It throws to stop the send. Absent for the REST
	 * routes, which never release without an approval.
	 */
	beforeAutoRelease?: (
		draft: {
			objectId: string
			kind: string
			text: string
			contentHash: string
			authorActorId: string | null
		},
		mode: 'always_allow' | 'ask_first',
	) => Promise<boolean>
}

/**
 * Only the approved-send path (send-object.ts) passes these: the caller of a tool or the REST
 * route cannot, so a file never goes out on a message nobody approved.
 */
export interface LinkedInSendExtras {
	attachments?: LinkedInFileAttachment[]
	/** Start the chat as a classic InMail (one credit). Only send_inmail, in inmail-send.ts, sets it. */
	inmail?: boolean
}

/**
 * A note or message that opens with a first name must open with this person's. Looked up only
 * for a text that carries a name, so one with no name costs no extra call. If the profile cannot
 * be read the send stops with that error: better a retry than a wrong name. Nothing is sent
 * when it refuses.
 */
async function assertGreetingMatchesProfile(
	client: LinkedInClient,
	accountId: string,
	identifier: string,
	text: string | undefined,
	label: 'note' | 'message',
): Promise<void> {
	const greeted = text ? greetingFirstName(text) : null
	if (!greeted) return
	const profile = await callLinkedInWithRetry<Record<string, unknown>>(() =>
		client.getProfile({ account_id: accountId, identifier }),
	)
	const person = toPerson(profile.body)
	if (person && !greetingMatchesProfile(greeted, person.name)) {
		throw new LinkedInActionRefusal(
			'refused_rule',
			'INVALID_INPUT',
			`The ${label} opens with the name ${greeted}, but this profile is ${person.name}. Nothing was sent. Fix the greeting and send again.`,
		)
	}
}

/**
 * The one person on the other side of a thread, read from its recent messages, or null when
 * there is no single one (we wrote first and nobody answered, or a group chat). A reply that
 * cannot be tied to one person is not checked.
 */
async function threadCounterpartUrn(
	client: LinkedInClient,
	accountId: string,
	threadId: string,
): Promise<string | null> {
	const upstream = await callLinkedInWithRetry<Record<string, unknown>>(() =>
		client.listMessages({ account_id: accountId, chat_id: threadId, limit: 20 }),
	)
	const others = new Set(
		normalizeMessages(upstream.body)
			.messages.filter((m) => !m.from_me && m.sender_urn)
			.map((m) => m.sender_urn),
	)
	return others.size === 1 ? ([...others][0] ?? null) : null
}

export async function sendLinkedInMessage(
	ctx: LinkedInOperationContext,
	input: {
		recipient_urn?: unknown
		body?: unknown
		idempotency_key?: unknown
		attachments?: unknown
	},
	extras: LinkedInSendExtras = {},
): Promise<{ message_id: string; chat_id?: string; sent_at: string }> {
	const validation = validateSendPayload(input)
	if (!validation.ok) {
		throw new LinkedInIntegrationError('INVALID_INPUT', validation.error)
	}
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	await assertGreetingMatchesProfile(
		client,
		pre.credentials.account_id,
		validation.payload.recipient_urn,
		validation.payload.body,
		'message',
	)
	// R11-A · a company-page fan-out instance sends from its own page mailbox,
	// not the personal inbox. Personal instances and pre-R11 REST callers fall
	// through to the personal default (`DEFAULT_LINKEDIN_INBOX`), which the
	// client applies when `inbox_id` is undefined.
	const inboxId =
		ctx.identity?.identityType === 'company_page' && ctx.identity.mailboxId
			? ctx.identity.mailboxId
			: undefined
	return withIdempotency({
		db: ctx.db,
		actorId: ctx.actorId,
		callerKey: validation.payload.idempotency_key,
		method: 'POST',
		path: '/api/integrations/linkedin-unipile/send-message',
		run: async () => {
			const upstream = await callLinkedInWithRetry<
				LinkedInSendMessageResponse | Record<string, unknown>
			>(
				() =>
					client.sendMessage({
						account_id: pre.credentials.account_id,
						recipient_urn: validation.payload.recipient_urn,
						body: validation.payload.body,
						...(inboxId ? { inbox_id: inboxId } : {}),
						...(extras.attachments?.length ? { attachments: extras.attachments } : {}),
						...(extras.inmail ? { inmail: true } : {}),
					}),
				{ mutating: true },
			)
			return normalizeSendResponse(upstream.body)
		},
	})
}

export async function replyToLinkedInThread(
	ctx: LinkedInOperationContext,
	input: {
		thread_id?: unknown
		body?: unknown
		idempotency_key?: unknown
		in_reply_to_message_id?: unknown
	},
	extras: LinkedInSendExtras = {},
): Promise<{ message_id: string; chat_id?: string; sent_at: string }> {
	const validation = validateReplyPayload(input)
	if (!validation.ok) {
		throw new LinkedInIntegrationError('INVALID_INPUT', validation.error)
	}
	if (!validation.payload.derived_key) {
		logger.warn('LinkedIn reply called without in_reply_to_message_id; using the supplied key', {
			actorId: ctx.actorId,
			threadId: validation.payload.thread_id,
		})
	}
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	if (greetingFirstName(validation.payload.body)) {
		const counterpart = await threadCounterpartUrn(
			client,
			pre.credentials.account_id,
			validation.payload.thread_id,
		)
		if (counterpart) {
			await assertGreetingMatchesProfile(
				client,
				pre.credentials.account_id,
				counterpart,
				validation.payload.body,
				'message',
			)
		}
	}
	return withIdempotency({
		db: ctx.db,
		actorId: ctx.actorId,
		callerKey: validation.payload.idempotency_key,
		method: 'POST',
		path: '/api/integrations/linkedin-unipile/reply',
		run: async () => {
			const upstream = await callLinkedInWithRetry<
				LinkedInSendMessageResponse | Record<string, unknown>
			>(
				() =>
					client.reply({
						account_id: pre.credentials.account_id,
						thread_id: validation.payload.thread_id,
						body: validation.payload.body,
						...(extras.attachments?.length ? { attachments: extras.attachments } : {}),
					}),
				{ mutating: true },
			)
			return normalizeSendResponse(upstream.body)
		},
	})
}

/**
 * LinkedIn (through the provider) answers 400 "limit: Expected number to be
 * less or equal to 25" for any larger page, so a bigger request is clamped
 * here instead of being sent and failing.
 */
export const LIST_CONVERSATIONS_MAX_LIMIT = 25

/**
 * Reads are NOT idempotency-tracked — only mutating verbs need dedup
 * (spec §5).
 *
 * With `person` set this is a lookup, not a page: the list is newest first and
 * has no person filter, so an older thread can sit beyond any page an agent is
 * willing to walk. See {@link findLinkedInConversationsWithPerson}.
 */
export async function listLinkedInConversations(
	ctx: LinkedInOperationContext,
	input: { limit?: number; cursor?: string; person?: string } = {},
): Promise<{ conversations: unknown[]; next_cursor?: string } | LinkedInPersonChatResult> {
	const person = typeof input.person === 'string' ? input.person.trim() : ''
	if (person) return findLinkedInConversationsWithPerson(ctx, person)
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	// R11-A · a page fan-out instance lists its own mailbox's chats, not the
	// personal one. Personal + pre-R11 REST callers get `undefined` → the client
	// falls through to `DEFAULT_LINKEDIN_INBOX` (`CLASSIC_PRIMARY`).
	const inboxId =
		ctx.identity?.identityType === 'company_page' && ctx.identity.mailboxId
			? ctx.identity.mailboxId
			: undefined
	const upstream = await callLinkedInWithRetry<
		LinkedInListConversationsResponse | Record<string, unknown>
	>(() =>
		client.listConversations({
			account_id: pre.credentials.account_id,
			limit:
				input.limit === undefined ? undefined : Math.min(input.limit, LIST_CONVERSATIONS_MAX_LIMIT),
			cursor: input.cursor,
			...(inboxId ? { inbox_id: inboxId } : {}),
		}),
	)
	return normalizeListResponse(upstream.body)
}

/** One existing chat with a person, as the provider's chat lookup returns it. */
export type LinkedInPersonChat = {
	/** Pass as `thread_id` to list_messages and reply. */
	thread_id: string
	inbox_id?: string
	/** False when the provider says the chat is empty (nothing was ever said in it). */
	has_history?: boolean
}

export type LinkedInPersonChatResult = {
	conversations: LinkedInPersonChat[]
	/** Who the lookup resolved to. Absent when a name matched several people. */
	person?: { name: string; profile_url: string; recipient_urn: string }
	/** A name matched several people: nothing was looked up. Retry with one profile_url. */
	candidates?: LinkedInPerson[]
	/** Present when `conversations` is empty, so a zero is never left to speak for itself. */
	empty_reason?: 'no_chat_with_person' | 'no_person_found' | 'several_people_found'
}

const PROVIDER_ID_RE = /^ACo[A-Za-z0-9_-]{10,}$/
const MAX_NAME_CANDIDATES = 5

/**
 * Find the existing chat with one person, by profile link, handle, provider id
 * or full name, through the provider's "Get a User Chat" lookup.
 *
 * A link, handle or provider id is exact. A name goes through people search and
 * is only used when it matches exactly one person: with several matches the
 * candidates come back and nothing is looked up, so a note is never drafted
 * against the wrong thread. Read-only, so no idempotency key.
 */
async function findLinkedInConversationsWithPerson(
	ctx: LinkedInOperationContext,
	person: string,
): Promise<LinkedInPersonChatResult> {
	const resolved = await resolveChatPerson(ctx, person)
	if ('result' in resolved) return resolved.result
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	const upstream = await callLinkedInWithRetry<Record<string, unknown>>(() =>
		client.getUserChat({ account_id: pre.credentials.account_id, user_id: resolved.userId }),
	)
	const { items } = readPage(upstream.body, 'chat lookup')
	const seen = new Set<string>()
	const conversations: LinkedInPersonChat[] = []
	for (const item of items) {
		const rec = (item ?? {}) as Record<string, unknown>
		const chatId = typeof rec.chat_id === 'string' ? rec.chat_id : ''
		if (!chatId || seen.has(chatId)) continue
		seen.add(chatId)
		conversations.push({
			thread_id: chatId,
			...(typeof rec.inbox_id === 'string' ? { inbox_id: rec.inbox_id } : {}),
			...(typeof rec.has_history === 'boolean' ? { has_history: rec.has_history } : {}),
		})
	}
	return {
		conversations,
		...(resolved.person ? { person: resolved.person } : {}),
		...(conversations.length === 0 ? { empty_reason: 'no_chat_with_person' as const } : {}),
	}
}

async function resolveChatPerson(
	ctx: LinkedInOperationContext,
	person: string,
): Promise<
	| { userId: string; person?: { name: string; profile_url: string; recipient_urn: string } }
	| { result: LinkedInPersonChatResult }
> {
	const looksLikeLink = /linkedin\.com\//i.test(person)
	const slug = slugFromLinkedinUrl(person)
	if (looksLikeLink && !slug) {
		throw new LinkedInIntegrationError(
			'INVALID_INPUT',
			'person must be a linkedin.com/in/<handle> profile link, a handle, a provider id or a full name',
		)
	}
	const providerId = normalizeProfileIdentifier(person)
	if (!looksLikeLink && PROVIDER_ID_RE.test(providerId)) return { userId: providerId }
	if (looksLikeLink || !/\s/.test(person)) {
		// A profile link or a one-word handle: exact, one profile read.
		const profile = await getLinkedInProfile(ctx, { identifier: slug ?? person })
		return {
			userId: profile.recipient_urn,
			person: {
				name: profile.name,
				profile_url: profile.profile_url,
				recipient_urn: profile.recipient_urn,
			},
		}
	}
	const found = await searchLinkedInPeople(ctx, { keywords: person, limit: MAX_NAME_CANDIDATES })
	if (found.people.length === 0) {
		return { result: { conversations: [], empty_reason: 'no_person_found' } }
	}
	if (found.people.length > 1) {
		return {
			result: {
				conversations: [],
				candidates: found.people.slice(0, MAX_NAME_CANDIDATES),
				empty_reason: 'several_people_found',
			},
		}
	}
	const only = found.people[0] as LinkedInPerson
	return {
		userId: only.recipient_urn,
		person: { name: only.name, profile_url: only.profile_url, recipient_urn: only.recipient_urn },
	}
}

/**
 * Read the messages in one conversation, newest-first, paged.
 *
 * `list_conversations` only returns a one-line preview per thread; this is how
 * an agent reads what was actually said before replying. Read-only, so no
 * idempotency key (spec §5 — only mutating verbs need dedup).
 */
export async function listLinkedInMessages(
	ctx: LinkedInOperationContext,
	input: { thread_id?: unknown; limit?: number; cursor?: string },
): Promise<{ messages: LinkedInMessage[]; next_cursor?: string }> {
	const threadId = typeof input.thread_id === 'string' ? input.thread_id.trim() : ''
	if (!threadId) {
		throw new LinkedInIntegrationError('INVALID_INPUT', 'thread_id is required')
	}
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	const upstream = await callLinkedInWithRetry<Record<string, unknown>>(() =>
		client.listMessages({
			account_id: pre.credentials.account_id,
			chat_id: threadId,
			limit: input.limit,
			cursor: input.cursor,
		}),
	)
	return normalizeMessages(upstream.body)
}

/**
 * List the connected account's LinkedIn connections (first-degree).
 *
 * Note this is `/users/me/relations` in the client, NOT `/users/relations` —
 * the latter resolves as a profile lookup and answers 200 with one unrelated
 * person.
 */
export async function listLinkedInConnections(
	ctx: LinkedInOperationContext,
	input: { limit?: number; cursor?: string } = {},
): Promise<{ people: LinkedInPerson[]; next_cursor?: string }> {
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	const upstream = await callLinkedInWithRetry<Record<string, unknown>>(() =>
		client.listRelations({
			account_id: pre.credentials.account_id,
			limit: input.limit,
			cursor: input.cursor,
		}),
	)
	// A relation wraps the person under `user`; search returns them flat.
	return normalizePeople(upstream.body, 'connections', (item) =>
		item && typeof item === 'object' ? ((item as Record<string, unknown>).user ?? item) : item,
	)
}

/** What `search_people` returns: the people plus enough context to read an empty page. */
export type LinkedInPeopleSearchResult = {
	people: LinkedInPerson[]
	next_cursor?: string
	/** The LinkedIn search URL actually used; open it in a browser to compare. */
	search_url: string
	/** Rows LinkedIn returned that we could not parse. Present only when above zero. */
	dropped_rows?: number
	/** True when `dropped_rows` is set: `people` is missing rows LinkedIn did return. */
	is_partial?: true
	/** Present when the call worked but LinkedIn returned no rows at all. */
	empty_reason?: 'upstream_returned_no_rows'
}

/**
 * Open people search across LinkedIn.
 *
 * Results are whatever LinkedIn's own people search returns for the connected
 * member — subject to their visibility — so most hits are 2nd/3rd degree and
 * NOT directly messageable. `network_distance` on each result is what tells
 * the agent that, which is why it is on the shared person shape.
 *
 * An empty `people` is never left to speak for itself: every result carries the
 * `search_url` that was actually run, rows we could not parse are counted in
 * `dropped_rows` with `is_partial`, and an empty page with nothing dropped says
 * `empty_reason` so a caller can tell a genuine zero from a lost row.
 */
export async function searchLinkedInPeople(
	ctx: LinkedInOperationContext,
	input: { keywords?: unknown; search_url?: unknown; limit?: number; cursor?: string },
): Promise<LinkedInPeopleSearchResult> {
	const keywords = typeof input.keywords === 'string' ? input.keywords.trim() : ''
	const searchUrl = typeof input.search_url === 'string' ? input.search_url.trim() : ''
	if (!keywords && !searchUrl) {
		throw new LinkedInIntegrationError('INVALID_INPUT', 'Provide keywords or search_url')
	}
	// Reject a non-LinkedIn URL rather than posting it upstream: `search_url`
	// is caller-supplied and goes into a request we make with the customer's
	// credential, so it must not become a way to point that request elsewhere.
	if (searchUrl && !/^https:\/\/(www\.)?linkedin\.com\//i.test(searchUrl)) {
		throw new LinkedInIntegrationError(
			'INVALID_INPUT',
			'search_url must be a https://www.linkedin.com/ search URL',
		)
	}
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	const upstream = await callLinkedInWithRetry<Record<string, unknown>>(() =>
		client.searchPeople({
			account_id: pre.credentials.account_id,
			keywords: keywords || undefined,
			url: searchUrl || undefined,
			limit: input.limit,
			cursor: input.cursor,
		}),
	)
	const { dropped, ...page } = parsePeoplePage(upstream.body, 'people search')
	const result: LinkedInPeopleSearchResult = {
		...page,
		// Same precedence as the client: a caller-supplied URL wins over keywords.
		search_url: searchUrl || buildPeopleSearchUrl(keywords),
	}
	if (dropped > 0) {
		result.dropped_rows = dropped
		result.is_partial = true
	} else if (page.people.length === 0) {
		result.empty_reason = 'upstream_returned_no_rows'
	}
	return result
}

/**
 * Fetch one person's profile by public handle or provider id. `me` returns the
 * connected account's own profile, which is how an agent answers "who am I
 * posting as".
 */
// ── Content-hash idempotency (Task 7b) ────────────────────────────────────
//
// LinkedIn v2's create-post / comment / reply-to-comment endpoints do NOT
// accept an Idempotency-Key header. Instead, the four destructive
// content/community tools dedup on
// `content_hash = sha256(canonical-json(request-body))`. Two identical calls
// collide on the `linkedin_tool_calls` primary key
// (actor_id, tool, content_hash): the first INSERT wins and hits LinkedIn;
// the second finds the row via ON CONFLICT DO NOTHING and replays the stored
// response verbatim, without a second LinkedIn call.
//
// Canonical-JSON via `fast-json-stable-stringify`: sorted keys, no
// whitespace, UTF-8. Semantically-identical bodies whose key order differs
// still produce the same hash. The docs are candid that
// semantically-identical `attachments` ordering could still miss the dedup
// key — the parent-bet notes accept that for v1 rather than gold-plating.

const LINKEDIN_TOOL_CALLS_TTL_MS = 24 * 60 * 60 * 1000

/**
 * Canonical-JSON serializer: sorted keys, no whitespace, UTF-8. Two objects
 * with the same fields in a different order serialize to the same string,
 * so their sha256 content hashes collide and dedup fires. Arrays keep their
 * order — swapping `attachments[0]` and `attachments[1]` produces a different
 * hash by design (the parent-bet notes accept this v1 limitation over
 * gold-plating). No circular-reference handling — the caller shape is a
 * plain-object tool request, not an arbitrary graph.
 */
export function canonicalJson(value: unknown): string {
	if (value === null || value === undefined) return JSON.stringify(null)
	if (typeof value !== 'object') return JSON.stringify(value)
	if (Array.isArray(value)) {
		return `[${value.map((v) => canonicalJson(v)).join(',')}]`
	}
	const rec = value as Record<string, unknown>
	const keys = Object.keys(rec).sort()
	const parts: string[] = []
	for (const key of keys) {
		if (rec[key] === undefined) continue
		parts.push(`${JSON.stringify(key)}:${canonicalJson(rec[key])}`)
	}
	return `{${parts.join(',')}}`
}

export function computeContentHash(body: unknown): string {
	return createHash('sha256').update(canonicalJson(body)).digest('hex')
}

/**
 * Content-hash dedup for the four destructive content/community tools. LinkedIn
 * v2's create-post / comment / reply endpoints accept no Idempotency-Key
 * header, so the content hash of the canonical request body stands in for one.
 *
 * CLAIM BEFORE WORK, for the same reason `withIdempotency` does it above. The
 * natural ordering — SELECT prior, run, INSERT ... ON CONFLICT DO NOTHING — is
 * check-then-act: two concurrent identical calls both miss the SELECT, both
 * publish, and the loser's row is silently swallowed by the ON CONFLICT, so
 * the response replayed for the next 24h can belong to a different real post.
 * A duplicate post on the customer's feed is user-visible and we cannot
 * retract it. The primary key is what serialises the callers, so the row has
 * to be claimed before the LinkedIn call, not written after it.
 *
 * Four outcomes on a duplicate:
 *   - winner finished, row inside the 24h TTL → replay its stored response.
 *   - winner still in flight → refuse with a retryable error. Running here is
 *     precisely the duplicate publish this function exists to prevent.
 *   - winner finished but the row is past the 24h TTL → the caller's retry
 *     window has elapsed, so take the row over and let a second call happen.
 *     (The nightly purge sweeps it either way; we decide at read time.)
 *   - winner's in-flight claim is older than the claim TTL → take it over.
 * Both takeovers go through one conditional UPDATE guarded on the status and
 * timestamp we just read, so two simultaneous takeovers cannot both win.
 */
async function withContentHashIdempotency<T extends Record<string, unknown>>(opts: {
	db: Database
	actorId: string
	tool: string
	requestBody: unknown
	run: () => Promise<T>
}): Promise<T & { replayed: boolean }> {
	const contentHash = computeContentHash(opts.requestBody)
	const rowKey = and(
		eq(linkedinToolCalls.actorId, opts.actorId),
		eq(linkedinToolCalls.tool, opts.tool),
		eq(linkedinToolCalls.contentHash, contentHash),
	)

	let claimed = false
	try {
		await opts.db.insert(linkedinToolCalls).values({
			actorId: opts.actorId,
			tool: opts.tool,
			contentHash,
			status: IN_FLIGHT_STATUS,
			response: {},
		})
		claimed = true
	} catch (err) {
		if (!isPrimaryKeyViolation(err)) throw err
	}

	if (!claimed) {
		const [prior] = await opts.db.select().from(linkedinToolCalls).where(rowKey).limit(1)

		// Gone between the failed insert and this read — purged, or the owner
		// released it after a failure. Retryable rather than racing again.
		if (!prior) {
			throw new LinkedInIntegrationError(
				'LINKEDIN_UNAVAILABLE',
				'Idempotency claim vanished mid-flight. Retry the request.',
			)
		}

		const completedCutoff = new Date(Date.now() - LINKEDIN_TOOL_CALLS_TTL_MS)
		if (prior.status !== IN_FLIGHT_STATUS && prior.createdAt >= completedCutoff) {
			return replayResponse<T>(prior.response)
		}

		const takeoverCutoff =
			prior.status === IN_FLIGHT_STATUS
				? new Date(Date.now() - IN_FLIGHT_CLAIM_TTL_MS)
				: completedCutoff
		const takenOver = await opts.db
			.update(linkedinToolCalls)
			.set({ status: IN_FLIGHT_STATUS, response: {}, createdAt: new Date() })
			.where(
				and(
					rowKey,
					eq(linkedinToolCalls.status, prior.status),
					lt(linkedinToolCalls.createdAt, takeoverCutoff),
				),
			)
			.returning({ contentHash: linkedinToolCalls.contentHash })

		if (takenOver.length === 0) {
			// Another request holds a live claim, or beat us to the takeover.
			// Refusing is the point: proceeding would publish a second time.
			throw new LinkedInIntegrationError(
				'LINKEDIN_UNAVAILABLE',
				'A request with this content hash is already in flight. Retry shortly.',
			)
		}
		if (prior.status === IN_FLIGHT_STATUS) {
			logger.warn('Took over a stale LinkedIn content-hash claim', {
				actorId: opts.actorId,
				tool: opts.tool,
			})
		}
	}

	let fresh: T
	try {
		fresh = await opts.run()
	} catch (err) {
		// Release the claim so a retry isn't blocked by work that never reached
		// LinkedIn. Best-effort: if this fails the row ages out via the TTL.
		// Same trade-off `withIdempotency` makes — a call that threw *after*
		// LinkedIn accepted it becomes re-runnable, which we accept because the
		// alternative blocks every honest retry for 24h.
		try {
			await opts.db.delete(linkedinToolCalls).where(rowKey)
		} catch (releaseErr) {
			logger.warn('Failed to release LinkedIn content-hash claim after an error', {
				actorId: opts.actorId,
				tool: opts.tool,
				error: releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
			})
		}
		throw err
	}

	try {
		await opts.db
			.update(linkedinToolCalls)
			.set({ status: COMPLETED_STATUS, response: fresh, createdAt: new Date() })
			.where(rowKey)
	} catch (err) {
		// The side effect already happened. Do NOT rethrow — that would hand the
		// caller a failure for work that succeeded and invite a retry that
		// re-publishes. The claim stays in flight and blocks duplicates until it
		// ages out, which is the safe direction to fail.
		logger.error('LinkedIn tool call succeeded but its dedup row was not persisted', {
			actorId: opts.actorId,
			tool: opts.tool,
			error: err instanceof Error ? err.message : String(err),
		})
	}
	return { ...(fresh as object), replayed: false } as T & { replayed: boolean }
}

// ── Content / community operations (Task 7b) ──────────────────────────────

export type PublishPostInput = {
	text?: unknown
	mentions?: unknown
	post_as?: unknown
	attachments?: unknown
	/**
	 * Workspace file ids: up to 9 PNG or JPEG images, or one MP4 or MOV video. The server reads
	 * the bytes; the caller never sends them.
	 */
	attachment_file_ids?: unknown
	can_read?: unknown
	can_comment?: unknown
	quoted_post_id?: unknown
	specifics?: unknown
}

export type PublishPostResult = {
	post_id: string
	post_url?: string
	published_at: string
	/** The LinkedIn identity the post went out as. Absent for callers without a fan-out identity. */
	posted_as?: { name: string; public_identifier: string }
}

/** A carousel holds up to 9 images, the same cap the tool schema had for raw attachments. */
const MAX_POST_IMAGES = 9

function normalizePublishResponse(body: unknown): PublishPostResult {
	const rec = (body ?? {}) as Record<string, unknown>
	const inner =
		rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : rec
	const postId =
		typeof inner.post_id === 'string' ? inner.post_id : typeof inner.id === 'string' ? inner.id : ''
	const postUrl =
		typeof inner.post_url === 'string'
			? inner.post_url
			: typeof inner.share_url === 'string'
				? inner.share_url
				: undefined
	const publishedAt =
		typeof inner.published_at === 'string' ? inner.published_at : new Date().toISOString()
	if (!postId) {
		logger.error('linkedin-unipile publish: 2xx with no readable post id', {
			responseKeys: Object.keys(inner),
		})
	}
	return postUrl
		? { post_id: postId, post_url: postUrl, published_at: publishedAt }
		: { post_id: postId, published_at: publishedAt }
}

function validatePublishPostInput(
	input: PublishPostInput,
	opts: { requirePostAs: boolean },
):
	| {
			ok: true
			payload: {
				text: string
				mentions?: LinkedInMention[]
				post_as?: string
				extras: Record<string, unknown>
				attachment_file_ids?: string[]
			}
	  }
	| {
			ok: false
			error: string
	  } {
	if (typeof input.text !== 'string' || input.text.length === 0) {
		return { ok: false, error: 'text is required' }
	}
	// LinkedIn's post-body limit is 3000 chars. We do NOT clamp here — the
	// LINKEDIN_POST_TOO_LONG classifier owns that outcome — but reject the
	// obvious oversized cases before spending a LinkedIn round-trip.
	if (input.text.length > 3000) {
		return { ok: false, error: 'text exceeds LinkedIn 3000-character limit' }
	}
	let postAs: string | undefined
	if (opts.requirePostAs) {
		if (typeof input.post_as !== 'string' || input.post_as.length === 0) {
			return { ok: false, error: 'page_id (post_as URN) is required for business-page publish' }
		}
		postAs = input.post_as
	} else if (typeof input.post_as === 'string' && input.post_as.length > 0) {
		postAs = input.post_as
	}
	let fileIds: string[] | undefined
	if (input.attachment_file_ids !== undefined) {
		const ids = input.attachment_file_ids
		if (
			!Array.isArray(ids) ||
			ids.length > MAX_POST_IMAGES ||
			!ids.every((id) => typeof id === 'string' && id.length > 0)
		) {
			return {
				ok: false,
				error: `attachment_file_ids must be a list of at most ${MAX_POST_IMAGES} workspace file ids`,
			}
		}
		if (ids.length > 0) fileIds = ids
	}
	if (fileIds && Array.isArray(input.attachments) && input.attachments.length > 0) {
		return { ok: false, error: 'pass attachment_file_ids or attachments, not both' }
	}
	const mentions = validateMentions(input.text, input.mentions)
	const extras: Record<string, unknown> = {}
	if (Array.isArray(input.attachments)) extras.attachments = input.attachments
	if (typeof input.can_read === 'string') extras.can_read = input.can_read
	if (typeof input.can_comment === 'string') extras.can_comment = input.can_comment
	if (typeof input.quoted_post_id === 'string') extras.quoted_post_id = input.quoted_post_id
	if (input.specifics && typeof input.specifics === 'object') {
		extras.specifics = input.specifics as Record<string, unknown>
	}
	return {
		ok: true,
		payload: {
			text: input.text,
			...(mentions ? { mentions } : {}),
			...(postAs ? { post_as: postAs } : {}),
			extras,
			...(fileIds ? { attachment_file_ids: fileIds } : {}),
		},
	}
}

/**
 * Publish a LinkedIn post from the connected personal profile. Dedup'd via the
 * `linkedin_tool_calls` content-hash ledger: two identical requests within the
 * 24h TTL fire LinkedIn once and return identical responses.
 */
export async function publishLinkedInPost(
	ctx: LinkedInOperationContext,
	input: PublishPostInput,
): Promise<PublishPostResult & { replayed: boolean }> {
	const validation = validatePublishPostInput(input, { requirePostAs: false })
	if (!validation.ok) {
		throw new LinkedInIntegrationError('INVALID_INPUT', validation.error)
	}
	// Read the files before anything is claimed or posted, so a bad file fails with nothing sent.
	const media = await loadPostMediaFiles(ctx, validation.payload.attachment_file_ids)
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	// R11-A · the identity URN is pulled from the fan-out cfg, NOT from the
	// tool args. A company_page instance always injects its `post_as`; a
	// personal instance always omits it (the wire treats absence as "post as
	// the connected personal profile"). Pre-R11 REST callers pass no cfg and
	// fall through to the legacy per-call `post_as` behaviour so shipped
	// Growth agents keep working across the migration.
	const postAsFromCfg =
		ctx.identity?.identityType === 'company_page' ? ctx.identity.identityUrn : undefined
	const postAs = postAsFromCfg ?? validation.payload.post_as
	// Hash the tool-facing request, not the LinkedIn wire body — an equivalent
	// request should collide even if LinkedIn renames a field later. `account_id`
	// is deliberately excluded because it identifies the caller's LinkedIn
	// credential, not the request semantics.
	// The file ids are in the hash (validation.payload carries them), so the same text with a
	// different image or video is a different post and a retry of the same call replays. A video
	// call can run for half a minute; the claim goes stale after 5 minutes, and a post is never
	// retried on a timeout (mutating), so a slow call cannot fire a second post.
	const requestBody = { tool: 'linkedin_publish_post', ...validation.payload }
	const published = await withContentHashIdempotency({
		db: ctx.db,
		actorId: ctx.actorId,
		tool: 'linkedin_publish_post',
		requestBody,
		run: async () => {
			const upstream = await callLinkedInWithRetry<Record<string, unknown>>(
				() =>
					client.publishPost({
						account_id: pre.credentials.account_id,
						text: validation.payload.text,
						...(validation.payload.mentions ? { mentions: validation.payload.mentions } : {}),
						...(postAs ? { post_as: postAs } : {}),
						...validation.payload.extras,
						...(media ? { attachments: media } : {}),
					}),
				{ mutating: true },
			)
			return normalizePublishResponse(upstream.body)
		},
	})
	return ctx.identity
		? {
				...published,
				posted_as: { name: ctx.identity.displayName, public_identifier: ctx.identity.identitySlug },
			}
		: published
}

async function loadPostMediaFiles(
	ctx: LinkedInOperationContext,
	fileIds: string[] | undefined,
): Promise<LinkedInFileAttachment[] | undefined> {
	if (!fileIds) return undefined
	const loaded: LinkedInFileAttachment[] = []
	for (const fileId of fileIds) {
		try {
			loaded.push(
				await loadPostMedia(
					{ db: ctx.db, storage: ctx.storage },
					{ workspaceId: ctx.workspaceId, fileId },
				),
			)
		} catch (err) {
			if (err instanceof LinkedInIntegrationError) {
				throw new LinkedInIntegrationError(err.code, `File ${fileId}: ${err.message}`, {
					httpStatus: err.httpStatus,
					retryable: err.retryable,
					cause: err,
				})
			}
			throw err
		}
		// Stop at the first sign of a mix, before another large file is read into memory.
		if (loaded.length > 1 && loaded.some((m) => isVideoType(m.content_type))) {
			throw new LinkedInIntegrationError(
				'INVALID_INPUT',
				'A post carries one video, or up to 9 images, never both. Nothing was posted.',
			)
		}
	}
	return loaded
}

export type CommentInput = { post_id?: unknown; text?: unknown; mentions?: unknown }
export type CommentResult = { comment_id: string; commented_at: string }

function normalizeCommentResponse(body: unknown): CommentResult {
	const rec = (body ?? {}) as Record<string, unknown>
	const inner =
		rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : rec
	const commentId =
		typeof inner.comment_id === 'string'
			? inner.comment_id
			: typeof inner.id === 'string'
				? inner.id
				: ''
	const commentedAt =
		typeof inner.commented_at === 'string'
			? inner.commented_at
			: typeof inner.created_at === 'string'
				? inner.created_at
				: new Date().toISOString()
	if (!commentId) {
		logger.error('linkedin-unipile comment: 2xx with no readable comment id', {
			responseKeys: Object.keys(inner),
		})
	}
	return { comment_id: commentId, commented_at: commentedAt }
}

export async function commentOnLinkedInPost(
	ctx: LinkedInOperationContext,
	input: CommentInput,
): Promise<CommentResult & { replayed: boolean }> {
	const postId = typeof input.post_id === 'string' ? input.post_id.trim() : ''
	const text = typeof input.text === 'string' ? input.text : ''
	if (!postId) throw new LinkedInIntegrationError('INVALID_INPUT', 'post_id is required')
	if (!text.length) throw new LinkedInIntegrationError('INVALID_INPUT', 'text is required')
	if (text.length > 3000) {
		throw new LinkedInIntegrationError(
			'INVALID_INPUT',
			'text exceeds LinkedIn 3000-character limit',
		)
	}
	const mentions = validateMentions(text, input.mentions)
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	// Tags are part of the hashed request, so the same text with other tags is another comment.
	// Left out when there are none, so a plain comment hashes exactly as it always did.
	const requestBody = {
		tool: 'linkedin_comment_on_post',
		post_id: postId,
		text,
		...(mentions ? { mentions } : {}),
	}
	return withContentHashIdempotency({
		db: ctx.db,
		actorId: ctx.actorId,
		tool: 'linkedin_comment_on_post',
		requestBody,
		run: async () => {
			const upstream = await callLinkedInWithRetry<Record<string, unknown>>(
				() =>
					client.commentOnPost({
						account_id: pre.credentials.account_id,
						post_id: postId,
						text,
						...(mentions ? { mentions } : {}),
					}),
				{ mutating: true },
			)
			return normalizeCommentResponse(upstream.body)
		},
	})
}

// ── R11-B destructive post CRUD (edit/delete) ─────────────────────────────
//
// Both verbs mutate a POST identified by `post_id`. Per spec §6, their dedup
// row is keyed on the extended tuple (actor_id, tool_name, target_id) — an
// extension of `computeContentHash`'s Phase 1 input where `target_id` is
// carried as an explicit field on the hashed request body, so retries of
// "delete post P" collapse to one Unipile call even when the raw payload is
// otherwise empty.
//
// Existing send/publish ledger behaviour is deliberately untouched: their
// request bodies still hash whatever fields the caller passed. Only the two
// destructive verbs adopt the target_id-on-the-hashed-body convention, and
// they do so via the SAME `withContentHashIdempotency` primitive that already
// serialises concurrent duplicate publishes — no fork of the claim path.
//
// `__delete_post` explicitly catches POST_NOT_FOUND and returns a success
// envelope (`already_deleted: true`) so an agent's retry against a
// tombstoned id doesn't propagate as an INVALID_INPUT-shaped tool error.
// `__edit_post` re-raises POST_NOT_FOUND unchanged — an edit against a
// missing post is a real failure the agent needs to see.

/**
 * Tool name of the R11-B destructive post CRUD verbs, used both as the ledger
 * `tool` key and as the flat MCP tool name in the current shell (R11-A will
 * re-namespace these to `linkedin-{acc}-{identity}__edit_post` /
 * `__delete_post` in its follow-up commits). Exported so the ledger
 * assertions in `linkedin-content-tools.test.ts` and the CRUD test can share
 * one definition.
 */
export const LINKEDIN_EDIT_POST_TOOL = 'linkedin_edit_post'
export const LINKEDIN_DELETE_POST_TOOL = 'linkedin_delete_post'

export type EditPostInput = {
	post_id?: unknown
	text?: unknown
	mentions?: unknown
	can_comment?: unknown
}

export type EditPostResult = {
	post_id: string
	edited_at: string
}

const LINKEDIN_CAN_COMMENT_VALUES = ['anyone', 'connections', 'no_one'] as const
type LinkedInCanComment = (typeof LINKEDIN_CAN_COMMENT_VALUES)[number]

function normalizeEditResponse(postId: string, body: unknown): EditPostResult {
	const rec = (body ?? {}) as Record<string, unknown>
	const inner =
		rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : rec
	const editedAt =
		typeof inner.edited_at === 'string'
			? inner.edited_at
			: typeof inner.updated_at === 'string'
				? inner.updated_at
				: new Date().toISOString()
	return { post_id: postId, edited_at: editedAt }
}

export async function editLinkedInPost(
	ctx: LinkedInOperationContext,
	input: EditPostInput,
): Promise<EditPostResult & { replayed: boolean }> {
	const postId = typeof input.post_id === 'string' ? input.post_id.trim() : ''
	if (!postId) throw new LinkedInIntegrationError('INVALID_INPUT', 'post_id is required')

	const text = typeof input.text === 'string' ? input.text : undefined
	if (text !== undefined && (text.length === 0 || text.length > 3000)) {
		throw new LinkedInIntegrationError(
			'INVALID_INPUT',
			'text must be a non-empty string, max 3000 chars',
		)
	}
	const mentions = validateMentions(text, input.mentions)
	let canComment: LinkedInCanComment | undefined
	if (input.can_comment !== undefined) {
		if (
			typeof input.can_comment !== 'string' ||
			!LINKEDIN_CAN_COMMENT_VALUES.includes(input.can_comment as LinkedInCanComment)
		) {
			throw new LinkedInIntegrationError(
				'INVALID_INPUT',
				`can_comment must be one of ${LINKEDIN_CAN_COMMENT_VALUES.join(', ')}`,
			)
		}
		canComment = input.can_comment as LinkedInCanComment
	}
	if (text === undefined && canComment === undefined) {
		throw new LinkedInIntegrationError(
			'INVALID_INPUT',
			'At least one of text or can_comment is required.',
		)
	}

	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)

	// Ledger request body: (tool, target_id) + the mutable fields. `target_id`
	// is the explicit field spec §6 asks for on hashContentInput for destructive
	// verbs — including it here means two edits of the SAME post_id with
	// different text hash differently (the caller wanted two edits, not one)
	// while a straight retry with the same body collapses to one Unipile call.
	const requestBody: Record<string, unknown> = {
		tool: LINKEDIN_EDIT_POST_TOOL,
		target_id: postId,
	}
	if (text !== undefined) requestBody.text = text
	if (mentions) requestBody.mentions = mentions
	if (canComment !== undefined) requestBody.can_comment = canComment

	return withContentHashIdempotency({
		db: ctx.db,
		actorId: ctx.actorId,
		tool: LINKEDIN_EDIT_POST_TOOL,
		requestBody,
		run: async () => {
			const upstream = await callLinkedInWithRetry<Record<string, unknown>>(
				() =>
					client.editPost({
						account_id: pre.credentials.account_id,
						post_id: postId,
						...(text !== undefined ? { text } : {}),
						...(mentions ? { mentions } : {}),
						...(canComment !== undefined ? { can_comment: canComment } : {}),
					}),
				{ mutating: true },
			)
			return normalizeEditResponse(postId, upstream.body)
		},
	})
}

export type DeletePostInput = { post_id?: unknown }

export type DeletePostResult = {
	post_id: string
	deleted_at: string
	/** true when LinkedIn returned POST_NOT_FOUND — the post was already gone. */
	already_deleted: boolean
}

export async function deleteLinkedInPost(
	ctx: LinkedInOperationContext,
	input: DeletePostInput,
): Promise<DeletePostResult & { replayed: boolean }> {
	const postId = typeof input.post_id === 'string' ? input.post_id.trim() : ''
	if (!postId) throw new LinkedInIntegrationError('INVALID_INPUT', 'post_id is required')

	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)

	// Same target_id-on-the-hashed-body convention as `editLinkedInPost`. For
	// __delete_post there is nothing else meaningful to hash — the whole
	// request semantic is "delete this post_id" — so the ledger key collapses
	// to (actor_id, 'linkedin_delete_post', hash({tool, target_id})), which is
	// the spec §6 extended tuple with target_id folded into the content hash.
	const requestBody = {
		tool: LINKEDIN_DELETE_POST_TOOL,
		target_id: postId,
	}

	return withContentHashIdempotency({
		db: ctx.db,
		actorId: ctx.actorId,
		tool: LINKEDIN_DELETE_POST_TOOL,
		requestBody,
		run: async () => {
			try {
				await callLinkedInWithRetry<Record<string, unknown>>(
					() =>
						client.deletePost({
							account_id: pre.credentials.account_id,
							post_id: postId,
						}),
					{ mutating: true },
				)
				return {
					post_id: postId,
					deleted_at: new Date().toISOString(),
					already_deleted: false,
				}
			} catch (err) {
				// POST_NOT_FOUND on delete is a SUCCESSFUL NO-OP (spec §5): the
				// post is already gone, which is the intended terminal state.
				// Fold it into the same success envelope with `already_deleted:
				// true` so the caller can tell the two apart without treating
				// either as an error worth escalating.
				if (isLinkedInIntegrationError(err) && err.code === 'POST_NOT_FOUND') {
					return {
						post_id: postId,
						deleted_at: new Date().toISOString(),
						already_deleted: true,
					}
				}
				throw err
			}
		},
	})
}

export type ReplyToCommentInput = { comment_id?: unknown; text?: unknown; mentions?: unknown }

export async function replyToLinkedInComment(
	ctx: LinkedInOperationContext,
	input: ReplyToCommentInput,
): Promise<CommentResult & { replayed: boolean }> {
	const commentId = typeof input.comment_id === 'string' ? input.comment_id.trim() : ''
	const text = typeof input.text === 'string' ? input.text : ''
	if (!commentId) throw new LinkedInIntegrationError('INVALID_INPUT', 'comment_id is required')
	if (!text.length) throw new LinkedInIntegrationError('INVALID_INPUT', 'text is required')
	if (text.length > 3000) {
		throw new LinkedInIntegrationError(
			'INVALID_INPUT',
			'text exceeds LinkedIn 3000-character limit',
		)
	}
	const mentions = validateMentions(text, input.mentions)
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	const requestBody = {
		tool: 'linkedin_reply_to_comment',
		comment_id: commentId,
		text,
		...(mentions ? { mentions } : {}),
	}
	return withContentHashIdempotency({
		db: ctx.db,
		actorId: ctx.actorId,
		tool: 'linkedin_reply_to_comment',
		requestBody,
		run: async () => {
			const upstream = await callLinkedInWithRetry<Record<string, unknown>>(
				() =>
					client.replyToComment({
						account_id: pre.credentials.account_id,
						comment_id: commentId,
						text,
						...(mentions ? { mentions } : {}),
					}),
				{ mutating: true },
			)
			return normalizeCommentResponse(upstream.body)
		},
	})
}

export type LinkedInComment = {
	comment_id: string
	author_urn: string
	author_name: string
	text: string
	created_at: string
}

const V2CommentSchema = z
	.object({
		id: z.string(),
		text: z.string().nullish(),
		created_at: z.string().optional(),
		author: z
			.object({ id: z.string().optional(), display_name: z.string().optional() })
			.passthrough()
			.optional(),
		author_id: z.string().optional(),
		author_name: z.string().optional(),
	})
	.passthrough()

function normalizeCommentsList(body: unknown): {
	comments: LinkedInComment[]
	next_cursor?: string
} {
	const { items, nextCursor } = readPage(body, 'post comments')
	const comments: LinkedInComment[] = []
	let skipped = 0
	for (const item of items) {
		const parsed = V2CommentSchema.safeParse(item)
		if (!parsed.success) {
			skipped++
			continue
		}
		const c = parsed.data
		comments.push({
			comment_id: c.id,
			author_urn: c.author?.id ?? c.author_id ?? '',
			author_name: c.author?.display_name ?? c.author_name ?? '',
			text: c.text ?? '',
			created_at: c.created_at ?? '',
		})
	}
	if (skipped > 0) {
		logger.warn('linkedin-unipile post comments: dropped unparseable rows', {
			skipped,
			total: items.length,
		})
	}
	return nextCursor ? { comments, next_cursor: nextCursor } : { comments }
}

/**
 * Read comments on a LinkedIn post, newest first, paged. Read-only, so no
 * content-hash dedup — the parent-bet spec §5 rule ("only mutating verbs
 * need dedup") applies here as it does to the messaging read tools.
 */
export async function readLinkedInPostComments(
	ctx: LinkedInOperationContext,
	input: { post_id?: unknown; limit?: number; cursor?: string },
): Promise<{ comments: LinkedInComment[]; next_cursor?: string }> {
	const postId = typeof input.post_id === 'string' ? input.post_id.trim() : ''
	if (!postId) throw new LinkedInIntegrationError('INVALID_INPUT', 'post_id is required')
	const parsed = parsePostId(postId)
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	const accountId = pre.credentials.account_id
	try {
		// The comments route takes the id a Get a Post response carries, so an activity
		// number is resolved first. The opaque id list_user_posts returns goes straight through.
		let subRoutePostId = parsed.kind === 'opaque' ? parsed.id : ''
		if (parsed.kind === 'activity') {
			const activityId = parsed.activityId
			const postResp = await callLinkedInWithRetry<Record<string, unknown>>(() =>
				client.retrievePost({ account_id: accountId, post_id: activityId }),
			)
			subRoutePostId = resolvedPostId(postResp.body) || activityId
		}
		const upstream = await callLinkedInWithRetry<Record<string, unknown>>(() =>
			client.readPostComments({
				account_id: accountId,
				post_id: subRoutePostId,
				limit: input.limit,
				cursor: input.cursor,
			}),
		)
		return normalizeCommentsList(upstream.body)
	} catch (err) {
		throw withAcceptedForms(err)
	}
}

export type PostEngagementResult = {
	post_id: string
	author_urn?: string
	published_at?: string
	text_preview?: string
	reactions: { total: number; sample: Array<{ user_urn: string; type: string }> }
	comments: { total: number }
	/**
	 * Per-sub-call error markers. `null` on a successful sub-call; the six-class
	 * code + message on failure. The whole tool call only fails if `retrievePost`
	 * fails (without base metadata there's nothing meaningful to return); a
	 * failed `listReactions` mid-cursor or a failed `countComments` leaves the
	 * partial envelope, with the marker set so the agent can see the degraded
	 * response.
	 */
	partial_errors: {
		reactions: { code: string; message: string } | null
		comments: { code: string; message: string } | null
	}
	/** True when `partial_errors` carries any non-null marker. */
	is_partial: boolean
}

/**
 * The id `retrievePost` returns on the Post object. Unipile's sub-routes
 * (reactions, comments) require the id from a *Get a Post* response, not the
 * native activity id the caller supplies — so a read that skips this resolves
 * the post, then asks for engagement against an id the sub-route rejects.
 * Same `data`-unwrap as `summarisePost`, since the envelope may or may not
 * nest the Post under `data`.
 */
function resolvedPostId(body: unknown): string {
	const rec = (body ?? {}) as Record<string, unknown>
	const inner =
		rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : rec
	return typeof inner.id === 'string' ? inner.id.trim() : ''
}

function summarisePost(body: unknown): {
	author_urn?: string
	published_at?: string
	text_preview?: string
} {
	const rec = (body ?? {}) as Record<string, unknown>
	const inner =
		rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : rec
	const author =
		inner.author && typeof inner.author === 'object'
			? (inner.author as Record<string, unknown>)
			: undefined
	const authorUrn =
		typeof inner.author_urn === 'string'
			? inner.author_urn
			: typeof author?.id === 'string'
				? (author.id as string)
				: undefined
	const publishedAt = typeof inner.published_at === 'string' ? inner.published_at : undefined
	const raw = typeof inner.text === 'string' ? inner.text : ''
	const textPreview = raw.length > 240 ? `${raw.slice(0, 240)}…` : raw || undefined
	return {
		...(authorUrn ? { author_urn: authorUrn } : {}),
		...(publishedAt ? { published_at: publishedAt } : {}),
		...(textPreview ? { text_preview: textPreview } : {}),
	}
}

type ReactionsCollection = {
	total: number
	sample: Array<{ user_urn: string; type: string }>
	error: { code: string; message: string } | null
}

/**
 * Paginate `listReactions`, accumulating across pages. A failure part-way
 * through the cursor does NOT discard what previous pages already yielded —
 * it stops paginating and returns the counts collected so far alongside the
 * error marker, which is the whole point of the partial envelope. Never
 * throws.
 */
async function collectReactions(
	client: LinkedInClient,
	accountId: string,
	postId: string,
	sampleCap = 50,
	pageCap = 10,
): Promise<ReactionsCollection> {
	const sample: Array<{ user_urn: string; type: string }> = []
	let total = 0
	let cursor: string | undefined
	for (let page = 0; page < pageCap; page++) {
		let body: Record<string, unknown>
		try {
			const upstream = await callLinkedInWithRetry<Record<string, unknown>>(() =>
				client.listReactions({ account_id: accountId, post_id: postId, cursor, limit: 50 }),
			)
			body = (upstream.body ?? {}) as Record<string, unknown>
		} catch (err) {
			logger.warn('linkedin-unipile reactions: page failed, returning partial totals', {
				postId,
				page,
				countedSoFar: total,
			})
			return { total, sample, error: reactionsErrorMarker(err) }
		}
		if (!Array.isArray(body.data)) {
			logger.error('linkedin-unipile reactions: no data array in response', {
				responseKeys: Object.keys(body),
			})
			return {
				total,
				sample,
				error: {
					code: 'LINKEDIN_UNAVAILABLE',
					message: 'LinkedIn reactions response had an unrecognised shape',
				},
			}
		}
		for (const item of body.data as unknown[]) {
			total++
			if (sample.length < sampleCap && item && typeof item === 'object') {
				const rec = item as Record<string, unknown>
				const user = rec.user as Record<string, unknown> | undefined
				const userUrn =
					typeof rec.user_id === 'string'
						? rec.user_id
						: typeof user?.id === 'string'
							? (user.id as string)
							: ''
				const reactionType =
					typeof rec.reaction_type === 'string'
						? rec.reaction_type
						: typeof rec.type === 'string'
							? rec.type
							: 'LIKE'
				if (userUrn) sample.push({ user_urn: userUrn, type: reactionType })
			}
		}
		const next = typeof body.next_cursor === 'string' ? body.next_cursor : undefined
		if (!next) return { total, sample, error: null }
		cursor = next
	}
	// Hit the page cap. Log so a viral-post enumeration surfaces in dashboards
	// but return what we have — this is not an error condition.
	logger.warn('linkedin-unipile reactions: hit page cap, returning partial totals', {
		postId,
		pageCap,
		countedSoFar: total,
	})
	return { total, sample, error: null }
}

function reactionsErrorMarker(err: unknown): { code: string; message: string } {
	if (err instanceof LinkedInIntegrationError) return { code: err.code, message: err.message }
	return { code: 'LINKEDIN_UNAVAILABLE', message: 'Unexpected error collecting reactions' }
}

async function safeCollectReactions(
	client: LinkedInClient,
	accountId: string,
	postId: string,
): Promise<{
	value: { total: number; sample: Array<{ user_urn: string; type: string }> }
	error: { code: string; message: string } | null
}> {
	try {
		const { total, sample, error } = await collectReactions(client, accountId, postId)
		return { value: { total, sample }, error }
	} catch (err) {
		// `collectReactions` is written not to throw; this is a backstop so an
		// unforeseen throw still degrades to a partial envelope, not a failed call.
		return { value: { total: 0, sample: [] }, error: reactionsErrorMarker(err) }
	}
}

async function safeCountComments(
	client: LinkedInClient,
	accountId: string,
	postId: string,
): Promise<{ value: { total: number }; error: { code: string; message: string } | null }> {
	try {
		const upstream = await callLinkedInWithRetry<Record<string, unknown>>(() =>
			client.countComments({ account_id: accountId, post_id: postId }),
		)
		const body = (upstream.body ?? {}) as Record<string, unknown>
		const paging = body.paging as Record<string, unknown> | undefined
		const total =
			typeof paging?.total_count === 'number'
				? paging.total_count
				: typeof body.total === 'number'
					? body.total
					: Array.isArray(body.data)
						? (body.data as unknown[]).length
						: 0
		return { value: { total }, error: null }
	} catch (err) {
		if (err instanceof LinkedInIntegrationError) {
			return { value: { total: 0 }, error: { code: err.code, message: err.message } }
		}
		return {
			value: { total: 0 },
			error: { code: 'LINKEDIN_UNAVAILABLE', message: 'Unexpected error counting comments' },
		}
	}
}

/**
 * Fan-out engagement read: `retrievePost` + `listReactions` (paginated) +
 * `countComments`. Each sub-call is handled independently — a paginated
 * `listReactions` failing mid-cursor returns a partial envelope with
 * `partial_errors.reactions` set and `is_partial: true`, rather than
 * collapsing the whole tool call. `retrievePost` failing IS terminal: the base
 * metadata is what the caller was asking for, so returning a synthetic empty
 * envelope would be worse than an honest failure. Read-only, so no
 * content-hash dedup — see the read-tools rule in the parent-bet spec §5.
 *
 * Impressions are NOT in the envelope. LinkedIn v2 does not expose them for
 * third-party posts. If Sebk's open A reverses, follow-on task.
 */
export async function getLinkedInPostEngagement(
	ctx: LinkedInOperationContext,
	input: { post_id?: unknown },
): Promise<PostEngagementResult> {
	const postId = typeof input.post_id === 'string' ? input.post_id.trim() : ''
	if (!postId) throw new LinkedInIntegrationError('INVALID_INPUT', 'post_id is required')
	const parsed = parsePostId(postId)
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	const acc = pre.credentials.account_id
	// A URL or URN is reduced to its activity number before the call.
	const retrieveId = parsed.kind === 'activity' ? parsed.activityId : parsed.id
	// retrievePost first — if the base post read fails, there's nothing to
	// return but an empty envelope, so treat that as terminal.
	const postResp = await callLinkedInWithRetry<Record<string, unknown>>(() =>
		client.retrievePost({ account_id: acc, post_id: retrieveId }),
	).catch((err) => {
		throw withAcceptedForms(err)
	})
	const summary = summarisePost(postResp.body)
	// Sub-routes take the id *retrievePost* returns, never the caller's input —
	// Unipile's reactions/comments endpoints only accept the Get-a-Post id. Fall
	// back to the input only when the response carried no usable id, so a
	// degenerate response degrades to the old behaviour rather than calling with
	// an empty segment.
	const subRoutePostId = resolvedPostId(postResp.body) || postId
	// Reactions + comments run concurrently — each is independent, and both
	// failing degrades to a base-metadata-only envelope rather than a total
	// failure. `Promise.all` is fine because both `safeCollectReactions` and
	// `safeCountComments` swallow their own errors.
	const [reactions, comments] = await Promise.all([
		safeCollectReactions(client, acc, subRoutePostId),
		safeCountComments(client, acc, subRoutePostId),
	])
	const isPartial = reactions.error !== null || comments.error !== null
	return {
		post_id: postId,
		...summary,
		reactions: reactions.value,
		comments: comments.value,
		partial_errors: { reactions: reactions.error, comments: comments.error },
		is_partial: isPartial,
	}
}

export async function getLinkedInProfile(
	ctx: LinkedInOperationContext,
	input: { identifier?: unknown; sections?: unknown },
): Promise<LinkedInProfile> {
	const identifier = typeof input.identifier === 'string' ? input.identifier.trim() : ''
	if (!identifier) {
		throw new LinkedInIntegrationError('INVALID_INPUT', 'identifier is required')
	}
	const wantsExperience = parseProfileSections(input.sections)
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	const account_id = pre.credentials.account_id
	const fetchProfile = (withSections: boolean) =>
		callLinkedInWithRetry<Record<string, unknown>>(() =>
			client.getProfile({
				account_id,
				identifier,
				...(withSections ? { with_sections: [EXPERIENCE_SECTION] } : {}),
			}),
		)
	let upstream: Awaited<ReturnType<typeof fetchProfile>>
	let experienceFailed = false
	if (wantsExperience) {
		try {
			upstream = await fetchProfile(true)
		} catch (err) {
			if (!isLinkedInIntegrationError(err)) throw err
			// LinkedIn may throttle or reject a section pull. Fall back to the
			// base profile so the call still answers; if the base fetch fails too
			// that error is the real one and propagates.
			logger.warn('linkedin-unipile get_profile: experience pull failed, falling back', {
				code: err.code,
			})
			experienceFailed = true
			upstream = await fetchProfile(false)
		}
	} else {
		upstream = await fetchProfile(false)
	}
	const person = toPerson(upstream.body)
	if (!person) {
		throw new LinkedInIntegrationError(
			'LINKEDIN_UNAVAILABLE',
			'LinkedIn profile response had an unrecognised shape',
		)
	}
	if (!wantsExperience) return person
	const experience = experienceFailed ? null : toExperience(upstream.body)
	return experience ? { ...person, experience } : { ...person, experience_unavailable: true }
}

/** The raw InMail credits of the connected account. Throws when the call fails. */
export async function readLinkedInInmailCredits(
	ctx: LinkedInOperationContext,
): Promise<InmailCredits> {
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	const upstream = await callLinkedInWithRetry<Record<string, unknown>>(() =>
		client.getInmailCredits({ account_id: pre.credentials.account_id }),
	)
	return parseInmailCredits(upstream.body)
}

/**
 * `get_inmail_balance`: the connected account's InMail credits and what is still sendable
 * above the floor we keep back. A failed credits call answers `seat: unknown` instead of an
 * error, so an agent that only wants to know whether to try an InMail gets an answer it can
 * act on. A missing or revoked credential still throws, as for every other tool.
 */
export async function getLinkedInInmailBalance(
	ctx: LinkedInOperationContext,
): Promise<InmailBalance> {
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	try {
		const upstream = await callLinkedInWithRetry<Record<string, unknown>>(() =>
			client.getInmailCredits({ account_id: pre.credentials.account_id }),
		)
		return deriveInmailBalance(parseInmailCredits(upstream.body))
	} catch (err) {
		if (!isLinkedInIntegrationError(err)) throw err
		logger.warn('linkedin-unipile get_inmail_balance: credits read failed', { code: err.code })
		return UNKNOWN_INMAIL_BALANCE
	}
}

/**
 * Validate the optional `sections` input. Absent or empty means off (the
 * default, which costs nothing and leaves the response unchanged). Only
 * "experience" is accepted for now; anything else is a clear input error rather
 * than a silent no-op.
 */
function parseProfileSections(raw: unknown): boolean {
	if (raw === undefined || raw === null) return false
	if (!Array.isArray(raw)) {
		throw new LinkedInIntegrationError(
			'INVALID_INPUT',
			'sections must be an array; the only supported value is "experience"',
		)
	}
	const unsupported = raw.filter((v) => v !== 'experience')
	if (unsupported.length > 0) {
		throw new LinkedInIntegrationError(
			'INVALID_INPUT',
			`unsupported sections ${JSON.stringify(unsupported)}; the only supported value is "experience"`,
		)
	}
	return raw.length > 0
}

/**
 * Send a LinkedIn connection-request (invitation) from the connected account
 * to a target member.
 *
 * NOT idempotency-tracked (spec residual on Task 7a). LinkedIn/LinkedIn give
 * the wire-level guarantee via `LINKEDIN_ALREADY_CONNECTED` — a duplicate
 * invite is rejected with that error class on the second call — so an
 * `idempotency_records` claim would only duplicate a check LinkedIn already
 * enforces server-side.
 *
 * `mutating: true` on the retry policy still holds: a 5xx that arrives
 * between LinkedIn accepting the invite and LinkedIn answering us must NOT be
 * transparently replayed. A replay would either (a) burn a second invite
 * quota against the same target with no user-visible effect, or (b) return
 * `LINKEDIN_ALREADY_CONNECTED` and confuse the caller into thinking the
 * connection existed before the first attempt.
 */
export async function sendLinkedInConnectionRequest(
	ctx: LinkedInOperationContext,
	input: { user_id?: unknown; message?: unknown },
): Promise<{ status: 'sent'; sent_at: string; invitation_id?: string }> {
	const userId = typeof input.user_id === 'string' ? input.user_id.trim() : ''
	if (!userId) {
		throw new LinkedInIntegrationError('INVALID_INPUT', 'user_id is required')
	}
	// `message` is deliberately unconstrained at the client — LinkedIn
	// enforces the 200-char invite-note cap on the wire (per Sebk's platform
	// sign-off 2026-09-07), and a client-side pre-check would drift from
	// LinkedIn's real behaviour the moment they change it. An empty string
	// after trim collapses to "no note" so the wire receives a bare invite
	// rather than an empty-string one.
	const rawMessage = typeof input.message === 'string' ? input.message : ''
	const message = rawMessage.trim().length > 0 ? rawMessage : undefined
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	await assertGreetingMatchesProfile(client, pre.credentials.account_id, userId, message, 'note')
	const upstream = await callLinkedInWithRetry<
		LinkedInConnectionRequestResponse | Record<string, unknown>
	>(
		() =>
			client.sendConnectionRequest({
				account_id: pre.credentials.account_id,
				user_id: userId,
				...(message !== undefined ? { message } : {}),
			}),
		{ mutating: true },
	)
	return normalizeConnectionRequestResponse(upstream.body)
}

function normalizeConnectionRequestResponse(
	body: LinkedInConnectionRequestResponse | Record<string, unknown>,
): { status: 'sent'; sent_at: string; invitation_id?: string } {
	const rec = (body ?? {}) as Record<string, unknown>
	const inner =
		rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : rec
	const invitationId =
		typeof inner.invitation_id === 'string'
			? inner.invitation_id
			: typeof inner.id === 'string'
				? inner.id
				: undefined
	const sentAt = typeof inner.sent_at === 'string' ? inner.sent_at : new Date().toISOString()
	return {
		status: 'sent',
		sent_at: sentAt,
		...(invitationId ? { invitation_id: invitationId } : {}),
	}
}

const SENT_INVITATIONS_DEFAULT_LIMIT = 50
const SENT_INVITATIONS_MAX_LIMIT = 100

/** An optional whole number within [min, max]; anything else is an input error naming the field. */
function optionalInt(raw: unknown, field: string, min: number, max: number): number | undefined {
	if (raw === undefined || raw === null) return undefined
	if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
		throw new LinkedInIntegrationError(
			'INVALID_INPUT',
			`${field} must be a whole number from ${min} to ${max}`,
		)
	}
	return raw
}

export type ListSentInvitationsResult = {
	invitations: SentInvitation[]
	total_pending: number | null
	next_offset: number | null
	/** Rows on this page with no date from LinkedIn. They never match older_than_days. */
	rows_without_date: number
}

/**
 * `list_sent_invitations`: the invitations this account sent that are still pending, one page
 * at a time. A read of the account's own list, so it is neither capped nor flagged.
 *
 * `older_than_days` keeps rows at least that many days old and never matches a row with no
 * date; `rows_without_date` says how many such rows the page held, so an empty result is not
 * mistaken for "nothing is stale". `next_offset` moves by what LinkedIn returned, not by what
 * the filter kept, so paging with a filter still walks the whole list.
 */
export async function listLinkedInSentInvitations(
	ctx: LinkedInOperationContext,
	input: { limit?: unknown; offset?: unknown; older_than_days?: unknown } = {},
	now: () => Date = () => new Date(),
): Promise<ListSentInvitationsResult> {
	const limit =
		optionalInt(input.limit, 'limit', 1, SENT_INVITATIONS_MAX_LIMIT) ??
		SENT_INVITATIONS_DEFAULT_LIMIT
	const offset = optionalInt(input.offset, 'offset', 0, Number.MAX_SAFE_INTEGER) ?? 0
	const olderThanDays = optionalInt(input.older_than_days, 'older_than_days', 0, 3650)
	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	const upstream = await callLinkedInWithRetry<Record<string, unknown>>(() =>
		client.listRelationRequests({ account_id: pre.credentials.account_id, offset, limit }),
	)
	const page = parseSentInvitations(upstream.body, now())
	// Where Unipile gives no send date, the age of an invitation counts from the first time a
	// list showed it, so note that for every undated row seen here.
	if (ctx.identity) {
		await recordFirstSeen(
			ctx.db,
			{
				workspaceId: ctx.workspaceId,
				actorId: ctx.actorId,
				integrationId: ctx.identity.integrationId,
			},
			page.invitations.filter((i) => i.sent_at === null),
		)
	}
	return {
		invitations:
			olderThanDays === undefined
				? page.invitations
				: page.invitations.filter((i) => i.age_days !== null && i.age_days >= olderThanDays),
		total_pending: page.total,
		next_offset: nextSentOffset(offset, limit, page),
		rows_without_date: page.invitations.filter((i) => i.sent_at === null).length,
	}
}

export type WithdrawInvitationResult = {
	invitation_id: string
	recipient_provider_id: string | null
	withdrawn: true
	already_withdrawn: boolean
	/** When LinkedIn lets this account invite the person again: the withdrawal plus 21 days. */
	can_reinvite_after: string
}

function refuseWithdrawal(message: string): never {
	throw new LinkedInActionRefusal('refused_rule', 'INVALID_INPUT', message)
}

/**
 * `withdraw_invitation`: takes back one pending invitation this account sent.
 *
 * Unipile's cancel call withdraws a sent invite and refuses a received one with the same call,
 * so the id is checked against the account's own sent list before anything is cancelled. The
 * caller passes an id only: the age that gates the call comes from LinkedIn's send date, or,
 * where LinkedIn gave none, from the first time our own list showed the id, never from the caller.
 *
 * Runs inside `withActionLog` (the daily cap of 30 is checked there, before this runs), and
 * refuses with `refused_rule` when a rule says no. Order here:
 *   1. A success already on the log for this invitation returns `already_withdrawn` at once. This
 *      comes before the sent-list lookup because a withdrawn invitation leaves the sent list, so
 *      asking the list afterwards would call it "not a sent invitation". Such a call is logged
 *      as `noop`, which the cap does not count.
 *   2. The id must be in the sent list, and at least 14 days old.
 *   3. Cancel. A 404 means it is already gone: `already_withdrawn`, also a `noop`.
 * The feature flag is checked when the tool is registered (mcp-server.ts).
 */
export async function withdrawLinkedInInvitation(
	ctx: LinkedInOperationContext,
	input: { invitation_id?: unknown },
	deps: {
		integrationId: string
		recorder: ActionRecorder
		now?: () => Date
		caches?: SentListCaches
	},
): Promise<WithdrawInvitationResult> {
	const invitationId = typeof input.invitation_id === 'string' ? input.invitation_id.trim() : ''
	if (!invitationId) {
		throw new LinkedInIntegrationError('INVALID_INPUT', 'invitation_id is required')
	}
	const now = (deps.now ?? (() => new Date()))()
	const { recorder } = deps
	recorder.set({ refId: invitationId })

	const prior = await findPriorWithdrawal(ctx.db, deps.integrationId, invitationId)
	if (prior) {
		recorder.set({ refId: invitationId, targetProviderId: prior.recipientProviderId })
		recorder.markNoop()
		return {
			invitation_id: invitationId,
			recipient_provider_id: prior.recipientProviderId,
			withdrawn: true,
			already_withdrawn: true,
			can_reinvite_after: addDays(prior.withdrawnAt, REINVITE_LOCK_DAYS).toISOString(),
		}
	}

	const pre = await preamble(ctx.db, ctx.actorId, ctx.workspaceId, { identity: ctx.identity })
	if (!pre.ok) throw pre.error
	const client = buildLinkedInClient(pre.credentials)
	const accountId = pre.credentials.account_id
	const scope = {
		workspaceId: ctx.workspaceId,
		actorId: ctx.actorId,
		integrationId: deps.integrationId,
	}

	const found = await findSentInvitation({
		accountKey: accountId,
		invitationId,
		nowMs: now.getTime(),
		caches: deps.caches,
		fetchPage: async (offset, limit) => {
			const upstream = await callLinkedInWithRetry<Record<string, unknown>>(() =>
				client.listRelationRequests({ account_id: accountId, offset, limit }),
			)
			return parseSentInvitations(upstream.body, now)
		},
		onPage: (rows) =>
			recordFirstSeen(
				ctx.db,
				scope,
				rows.filter((row) => row.sent_at === null),
			),
	})
	if (!found) {
		refuseWithdrawal(
			`Invitation ${invitationId} is not in this account's list of pending sent invitations: not a sent invitation; this tool never refuses received invites. Nothing was withdrawn.`,
		)
	}
	recorder.set({ refId: invitationId, targetProviderId: found.recipient_provider_id })

	// The age is recomputed here, not read from the cached row, which may be 10 minutes old.
	let ageDays = inviteAgeDays(found.sent_at, now)
	if (found.sent_at === null) {
		const firstSeen = await findFirstSeen(ctx.db, deps.integrationId, invitationId)
		ageDays = inviteAgeDays(firstSeen ? firstSeen.toISOString() : null, now)
		if (ageDays === null) {
			refuseWithdrawal(
				`The age of invitation ${invitationId} is unknown: LinkedIn gave no send date and this account's list has not shown it before. Nothing was withdrawn. List the sent invitations, then try again.`,
			)
		}
	}
	if (ageDays === null || ageDays < WITHDRAW_MIN_AGE_DAYS) {
		const basis =
			found.sent_at === null
				? " (LinkedIn gave no send date, so the age counts from when this account's list first showed it)"
				: ''
		refuseWithdrawal(
			`Invitation ${invitationId} is ${ageDays ?? 0} days old${basis}; only invitations at least ${WITHDRAW_MIN_AGE_DAYS} days old can be withdrawn. Nothing was withdrawn.`,
		)
	}

	let alreadyGone = false
	try {
		await callLinkedInWithRetry(
			() => client.cancelRelationRequest({ account_id: accountId, request_id: invitationId }),
			{ mutating: true },
		)
	} catch (err) {
		// The sent list just showed this id, so a 404 is about the request: it is already gone.
		if (!(isLinkedInIntegrationError(err) && err.httpStatus === 404)) throw err
		alreadyGone = true
	}
	forgetSentInvitation(accountId, invitationId, deps.caches)
	if (alreadyGone) recorder.markNoop()
	return {
		invitation_id: invitationId,
		recipient_provider_id: found.recipient_provider_id,
		withdrawn: true,
		already_withdrawn: alreadyGone,
		can_reinvite_after: addDays(now, REINVITE_LOCK_DAYS).toISOString(),
	}
}
