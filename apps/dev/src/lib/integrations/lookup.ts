import type { KmsProvider } from '@maskin/auth/kms'
import type { Database } from '@maskin/db'
import { INTEGRATION_STATUS_ACTIVE, type Integration, integrations } from '@maskin/db/schema'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { capturePosthogEvent } from '../analytics/posthog'
import { decryptStoredCredential } from '../crypto'
import { recordEvent } from '../events/record-event'
import { getKmsProvider } from '../keychain-kms'
import { hasAnyAccess, resolveEffectiveLevel } from './agent-access'
import { insertCredentialAccessLog } from './credential-audit'
import {
	CredentialNotFoundError,
	CredentialPendingError,
	CredentialUnavailableError,
	CredentialUndoneError,
	ScopeDeniedError,
} from './errors'
import { mintHeaders, vaultHeaders } from './header-mint'
import type { DecryptedCredential } from './types'

/**
 * Providers whose credentials are actor-scoped: a workspace can hold multiple
 * connected accounts for the same provider, one per actor. The single source
 * of truth for this decision — the schema treats `integrations.actor_id` as
 * a plain nullable column, so nothing at the DB layer prevents a caller from
 * storing an actor-scoped credential for a provider not listed here. Adding
 * to this set is a conscious call: it changes the uniqueness contract from
 * "one connection per workspace" to "one connection per (workspace, actor)"
 * for that provider, and every reader that fetches its credentials must
 * supply a real actorId.
 */
export const actorScopedProviders = new Set<string>(['linkedin-unipile'])

/**
 * Fetches the connected credential row for a (workspace, provider, actor)
 * triple, gated by the actor-scoped-provider allow-list.
 *
 * - For a provider IN `actorScopedProviders`: matches on the exact
 *   `actor_id = actorId`. Passing `actorId = null` for a scoped provider is a
 *   caller bug (there is no workspace-shared row to fall back to) and returns
 *   null — the read cannot silently promote a workspace-scoped row into an
 *   actor-scoped surface. Pass `{ fallbackToAnyActor: true }` to widen the
 *   read to any connected identity in the workspace — see below.
 * - For any other provider: matches on `actor_id IS NULL`, preserving the
 *   pre-0065 workspace-scoped semantics regardless of what the caller passes
 *   for `actorId`. This makes it safe to thread an actorId through every call
 *   site — the allow-list is what decides whether it's honored.
 *
 * In both cases `status = 'active'` is required, so pending, errored or
 * revoked connections never leak to a caller expecting live credentials.
 * `'active'` is the vocabulary every write path in routes/integrations.ts
 * uses and every other reader filters on — this helper must not invent its
 * own status value, or it silently matches nothing.
 */
export interface IntegrationCredentialOptions {
	/**
	 * For an actor-scoped provider, fall back to ANY connected identity in the
	 * workspace when the calling actor has none of its own.
	 *
	 * Actor-scoping exists so a workspace can hold several connected accounts
	 * for one provider — one per human — and so the LinkedIn add-on can bill
	 * per identity. It was never meant to mean "only the human who connected
	 * may use it": agents are actors too and never go through a connect flow,
	 * so a strict read makes the credential unreachable from exactly the place
	 * it is meant to be used (an agent's MCP tool call). Same expectation
	 * every other provider sets — one person connects Gmail, every agent in
	 * the workspace can use it.
	 *
	 * Callers that must resolve one specific human's account (billing counts,
	 * the reconnect surface) leave this off and get the strict behaviour.
	 */
	fallbackToAnyActor?: boolean
	/**
	 * Keychain read context. With it, the call resolves the row the same way and
	 * then reads it through {@link getCredential}: scope enforced, audit row
	 * written, value decrypted. Without it the call returns the raw row exactly
	 * as before, for the readers that decrypt it themselves.
	 */
	ctx?: CredentialReadContext
}

export async function getIntegrationCredential(
	db: Database,
	workspaceId: string,
	provider: string,
	actorId: string | null,
	options: IntegrationCredentialOptions & { ctx: CredentialReadContext },
): Promise<DecryptedCredential | null>
/**
 * @deprecated The no-ctx form returns the raw row with the credential sealed and
 * writes no audit row. Pass options.ctx instead. credential-readers.guard.test.ts
 * fails if any shipped code calls this form; it stays only for the lookup
 * semantics tests.
 */
export async function getIntegrationCredential(
	db: Database,
	workspaceId: string,
	provider: string,
	actorId: string | null,
	options?: IntegrationCredentialOptions,
): Promise<Integration | null>
export async function getIntegrationCredential(
	db: Database,
	workspaceId: string,
	provider: string,
	actorId: string | null,
	options: IntegrationCredentialOptions = {},
): Promise<Integration | DecryptedCredential | null> {
	const row = await findIntegrationRow(db, workspaceId, provider, actorId, options)
	if (!options.ctx) return row
	return row ? getCredential(db, workspaceId, row.id, options.ctx) : null
}

/**
 * Resolves which row a (workspace, provider, actor) lookup means, without
 * reading it: the row comes back with its credentials still sealed. A caller
 * that needs the row first (to gate on status or whose connection it is) and
 * then the value calls this, then getCredential. Never decrypt the row yourself.
 */
export async function findIntegrationRow(
	db: Database,
	workspaceId: string,
	provider: string,
	actorId: string | null,
	options: IntegrationCredentialOptions,
): Promise<Integration | null> {
	const requiresActor = actorScopedProviders.has(provider)
	if (requiresActor && !actorId && !options.fallbackToAnyActor) return null
	// A Keychain read also sees a chat capture still inside its undo window
	// (readable on purpose: the session that triggered it resumes at once).
	// Registered providers only. A workspace can hold several bring-your-own keys under
	// one provider name (a chat-captured github key next to the GitHub App install),
	// and a provider name alone cannot say which one is wanted. BYO keys are read by
	// id through getCredential.
	const scope = and(
		eq(integrations.workspaceId, workspaceId),
		eq(integrations.provider, provider),
		eq(integrations.providerMode, 'registered'),
		options.ctx
			? inArray(integrations.status, [INTEGRATION_STATUS_ACTIVE, 'pending_undo'])
			: eq(integrations.status, INTEGRATION_STATUS_ACTIVE),
	)
	if (requiresActor && actorId) {
		const [own] = await db
			.select()
			.from(integrations)
			.where(and(scope, eq(integrations.actorId, actorId)))
			.limit(1)
		if (own) return own
		if (!options.fallbackToAnyActor) return null
	}
	if (requiresActor) {
		// Deterministic pick: oldest connected identity wins. Sending as a
		// human is not something to decide by whichever row Postgres happens to
		// return, and an unordered read would silently change whose LinkedIn an
		// agent posts from as soon as a second person connects.
		const [any] = await db
			.select()
			.from(integrations)
			.where(scope)
			.orderBy(asc(integrations.createdAt))
			.limit(1)
		return any ?? null
	}
	// Same oldest-wins rule as the fallback above. A workspace can hold more than
	// one workspace-scoped row for a provider (Drive allows two Google accounts
	// with actor_id NULL), so an unordered limit(1) would pick whichever row
	// Postgres returns. The id tiebreak keeps equal timestamps deterministic.
	const rows = await db
		.select()
		.from(integrations)
		.where(and(scope, isNull(integrations.actorId)))
		.orderBy(asc(integrations.createdAt), asc(integrations.id))
		.limit(1)
	return rows[0] ?? null
}

/**
 * Every active connection of a workspace-scoped provider, oldest first (the order that decides
 * which one a lookup without an account means). Rows only: nothing is decrypted here.
 */
export async function listActiveIntegrationRows(
	db: Database,
	workspaceId: string,
	provider: string,
): Promise<Array<{ id: string; externalId: string | null }>> {
	return db
		.select({ id: integrations.id, externalId: integrations.externalId })
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, provider),
				eq(integrations.providerMode, 'registered'),
				eq(integrations.status, INTEGRATION_STATUS_ACTIVE),
				isNull(integrations.actorId),
			),
		)
		.orderBy(asc(integrations.createdAt), asc(integrations.id))
}

// ── Keychain: the single choke point ────────────────────────────────────────

export type CredentialReadContext = {
	requestingActorId: string
	requestingLoopId?: string | null
	/** The chat the read happens in: an Allow for this one chat counts. */
	conversationId?: string | null
	/**
	 * For audit. Null when the caller has no session (a human REST call, a route
	 * that never receives the session header). Never invent one: the audit column
	 * is nullable and the hash input already folds null to an empty string.
	 */
	sessionId?: string | null
	/** Host or URL being called. Audit only. */
	outboundTarget?: string
	/** Correlation id, for audit. */
	requestId: string
}

export interface GetCredentialDeps {
	/** Defaults to the process KMS provider built from KEYCHAIN_MASTER_KEY. */
	kms?: KmsProvider
}

/**
 * Every read of a stored credential goes through here. In order: load the row,
 * accept only active or pending_undo, enforce agent grants against the
 * requesting actor or loop, unwrap the DEK and decrypt, then write the audit row.
 * The value is returned only after the audit row has committed, so a read with
 * no log row cannot reach a caller. A denied scope check writes an events row
 * and no audit row (nothing was read). Failure is always a typed error, never null.
 *
 * The audit insert comes after the decrypt, in its own short transaction that
 * holds a per-workspace lock until commit, so no KMS call happens under the lock.
 */
export async function getCredential(
	db: Database,
	workspaceId: string,
	integrationId: string,
	ctx: CredentialReadContext,
	deps: GetCredentialDeps = {},
): Promise<DecryptedCredential> {
	const [row] = await db
		.select()
		.from(integrations)
		.where(and(eq(integrations.id, integrationId), eq(integrations.workspaceId, workspaceId)))
		.limit(1)
	if (!row) throw new CredentialNotFoundError(integrationId)

	if (row.status === 'undone') throw new CredentialUndoneError(integrationId)
	if (row.status === 'pending') throw new CredentialPendingError(integrationId)
	if (row.status !== INTEGRATION_STATUS_ACTIVE && row.status !== 'pending_undo') {
		throw new CredentialUnavailableError(integrationId, row.status)
	}

	// The saved credential as a whole (no tool): on or off.
	const access = await resolveEffectiveLevel(db, workspaceId, row.id, ctx.requestingActorId, null, {
		conversationId: ctx.conversationId,
	})
	if (access === null || !hasAnyAccess(access)) {
		await recordEvent(db, {
			workspaceId,
			actorId: ctx.requestingActorId,
			action: 'credential_scope_denied',
			entityType: 'integration',
			entityId: row.id,
			data: {
				attention: 3,
				provider: row.provider,
				request_id: ctx.requestId,
				session_id: ctx.sessionId ?? null,
				loop_id: ctx.requestingLoopId ?? null,
				outbound_target: ctx.outboundTarget ?? null,
			},
		})
		throw new ScopeDeniedError(integrationId, ctx.requestingActorId)
	}

	// Legacy rows (no dek_ciphertext) never touch KMS, so resolve it lazily.
	const kms: KmsProvider = deps.kms ?? {
		encrypt: (ws, dek) => getKmsProvider().encrypt(ws, dek),
		decrypt: (ws, wrapped) => getKmsProvider().decrypt(ws, wrapped),
	}
	// Undone rows are refused above; a NULL on any other status is a broken row, and
	// the migration's CHECK keeps that from existing. Refuse rather than decrypt(null).
	if (row.credentials === null) throw new CredentialUndoneError(integrationId)
	const value = await decryptStoredCredential(kms, {
		workspaceId,
		credentials: row.credentials,
		dekCiphertext: row.dekCiphertext,
	})

	await db.transaction((tx) =>
		insertCredentialAccessLog(tx, {
			workspaceId,
			integrationId: row.id,
			actorId: ctx.requestingActorId,
			sessionId: ctx.sessionId ?? null,
			loopId: ctx.requestingLoopId ?? null,
			outboundTarget: ctx.outboundTarget ?? null,
			action: 'read',
			source: row.source,
			requestId: ctx.requestId,
		}),
	)

	void capturePosthogEvent('keychain_credential_accessed', ctx.requestingActorId, {
		workspace_id: workspaceId,
		integration_id: row.id,
		provider: row.provider,
		provider_mode: row.providerMode,
		source: row.source,
		has_outbound_target: !!ctx.outboundTarget,
	})

	const adapterKind =
		typeof (row.metadata as { adapterKind?: unknown } | null)?.adapterKind === 'string'
			? (row.metadata as { adapterKind: string }).adapterKind
			: null
	return {
		id: row.id,
		workspaceId,
		provider: row.provider,
		providerMode: row.providerMode,
		source: row.source,
		value,
		credentialSource: adapterKind ? (adapterKind as `external:${string}`) : 'vault',
		getHeaders: (headerCtx) =>
			adapterKind
				? mintHeaders(adapterKind, row.id, headerCtx)
				: Promise.resolve(vaultHeaders(row.provider, value)),
		// A credential must not leak into a log line through JSON.stringify.
		toJSON: () => ({ id: row.id, workspaceId, provider: row.provider }),
	} as DecryptedCredential
}
