import type { Database, Transaction } from '@maskin/db'
import { type Integration, integrations, workspaceMembers } from '@maskin/db/schema'
import { deregisterLinkedInMcpInstancesForIntegration } from '@maskin/mcp/linkedin'
import { and, eq, inArray, isNotNull, ne, or, sql } from 'drizzle-orm'
import { decrypt } from './crypto'
import { recordEvent } from './events/record-event'
import { requireCredentials } from './integrations/credential-column'
import { detachProviderMcpServers } from './integrations/mcp-detach'
import { getProvider } from './integrations/registry'
import type { StoredCredentials } from './integrations/types'
import { LINKEDIN_IDENTITY_PROVIDER } from './linkedin-addon'
import { syncLinkedInAddonQuantity } from './linkedin-addon-billing'
import { logger } from './logger'
import { insertNotificationsWithEvents } from './notifications'

/** Why the row was switched off, as written on its audit event. */
export const ACCOUNT_DELETED_REASON = 'connected_by_deleted_account'

/** What the owners' notification is filed under. */
export const INTEGRATION_DISCONNECTED_NOTIFICATION = 'integration.disconnected_account_deleted'

/** Statuses that are already off: only the leftover secret is wiped, nothing is revoked or announced. */
const ALREADY_OFF_STATUSES = ['revoked', 'inactive', 'pending']

const isAlreadyOff = (row: Integration) => ALREADY_OFF_STATUSES.includes(row.status)

export type DisconnectedIntegration = {
	row: Integration
	/** Read before the secret was wiped, so the provider can still be told after the commit. */
	credentials: StoredCredentials | null
}

/**
 * Switches off every integration a person connected, inside the account-delete transaction.
 *
 * A connected account (their mail, their LinkedIn login, an OAuth grant) holds a credential that
 * is the person's own and keeps working after they are gone. So for each integration they
 * connected (created it, or it is scoped to them) in a workspace that stays:
 *   - the secret and its key are wiped,
 *   - the row is marked 'inactive', the same "needs a reconnect" state a flow install uses, which
 *     no credential reader accepts, so agents get a refusal instead of a silent failure,
 *   - the row, its config and other people's agent access settings stay, so an owner can
 *     reconnect with their own login,
 *   - the workspace owners get one notification naming what was disconnected.
 * A row that was already off (revoked, inactive, pending) only loses its secret: no audit event,
 * no provider revoke and no mention in the notice.
 *
 * Left alone: a workspace's own sign-in app (provider mode 'oauth_app'; it is settings, not a
 * person's login) and rows with nothing to wipe. Rows in workspaces erased with the account are
 * excluded because the purge deletes them.
 *
 * Call this after the person's memberships are removed, so they are not notified about their own
 * deletion. Run {@link finishIntegrationDisconnects} after the commit.
 */
export async function disconnectIntegrationsOfDeletedActor(
	tx: Transaction,
	actorId: string,
	purgedWorkspaceIds: ReadonlySet<string>,
): Promise<DisconnectedIntegration[]> {
	const rows = await tx
		.select()
		.from(integrations)
		.where(
			and(
				or(eq(integrations.createdBy, actorId), eq(integrations.actorId, actorId)),
				ne(integrations.providerMode, 'oauth_app'),
				isNotNull(integrations.credentials),
				ne(integrations.credentials, ''),
			),
		)
		.for('update')
	const kept = rows.filter((r) => !purgedWorkspaceIds.has(r.workspaceId))
	if (kept.length === 0) return []

	const disconnected: DisconnectedIntegration[] = kept.map((row) => ({
		row,
		credentials: readCredentials(row),
	}))

	await tx
		.update(integrations)
		.set({
			credentials: '',
			dekCiphertext: null,
			// A row that is already off (revoked, inactive, pending) keeps its status; only its secret goes.
			status: sql`CASE WHEN ${integrations.status} IN ('revoked', 'inactive', 'pending') THEN ${integrations.status} ELSE 'inactive' END`,
			updatedAt: new Date(),
		})
		.where(
			inArray(
				integrations.id,
				kept.map((r) => r.id),
			),
		)

	// Only rows that were live are switched off, audited and announced.
	const switchedOff = kept.filter((r) => !isAlreadyOff(r))
	for (const row of switchedOff) {
		await recordEvent(tx, {
			workspaceId: row.workspaceId,
			actorId,
			action: 'updated',
			entityType: 'integration',
			entityId: row.id,
			data: { status: 'inactive', reason: ACCOUNT_DELETED_REASON },
		})
	}

	await notifyOwners(tx, actorId, switchedOff)
	return disconnected
}

/** Reads the secret before it is wiped; a row that cannot be read has nothing to tell a provider. */
function readCredentials(row: Integration): StoredCredentials | null {
	try {
		return JSON.parse(decrypt(requireCredentials(row))) as StoredCredentials
	} catch {
		return null
	}
}

async function notifyOwners(tx: Transaction, deletedActorId: string, rows: Integration[]) {
	const byWorkspace = new Map<string, Integration[]>()
	for (const r of rows)
		byWorkspace.set(r.workspaceId, [...(byWorkspace.get(r.workspaceId) ?? []), r])

	for (const [workspaceId, list] of byWorkspace) {
		const owners = await tx
			.select({ actorId: workspaceMembers.actorId })
			.from(workspaceMembers)
			.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.role, 'owner')))
		if (owners.length === 0) continue

		const names = list.map((r) => r.displayName ?? r.provider)
		await insertNotificationsWithEvents(tx, {
			workspaceId,
			actorId: deletedActorId,
			rows: owners.map((o) => ({
				workspaceId,
				type: INTEGRATION_DISCONNECTED_NOTIFICATION,
				title: 'Integrations disconnected',
				content: `${names.join(', ')} ${
					names.length === 1 ? 'was' : 'were'
				} connected by a person who deleted their account. The login was removed and the integration needs a reconnect with your own login.`,
				metadata: { integration_ids: list.map((r) => r.id), reason: ACCOUNT_DELETED_REASON },
				sourceActorId: deletedActorId,
				targetActorId: o.actorId,
				status: 'pending',
			})),
		})
	}
}

/**
 * After the commit: tell each provider to revoke the token it issued, and drop the MCP servers
 * agents copied from it. Both are best effort. The secret is already gone from our database, so
 * a provider that cannot be reached leaves nothing usable on our side.
 */
export async function finishIntegrationDisconnects(
	db: Database,
	actorId: string,
	disconnected: DisconnectedIntegration[],
): Promise<void> {
	const linkedInWorkspaceIds = new Set<string>()
	for (const { row, credentials } of disconnected) {
		if (isAlreadyOff(row)) continue
		try {
			const provider = getProvider(row.provider)
			if (credentials && provider.preDisconnect) {
				await provider.preDisconnect({
					db,
					integrationId: row.id,
					workspaceId: row.workspaceId,
					credentials,
					externalId: row.externalId,
				})
			}
		} catch (err) {
			logger.warn('account: provider revoke failed', {
				integrationId: row.id,
				provider: row.provider,
				error: err instanceof Error ? err.message : String(err),
			})
		}
		await detachProviderMcpServers(db, row, actorId)
		if (row.provider === LINKEDIN_IDENTITY_PROVIDER) {
			// Same as a normal disconnect: drop the identity's fan-out MCP instances.
			deregisterLinkedInMcpInstancesForIntegration(row.id)
			linkedInWorkspaceIds.add(row.workspaceId)
		}
	}

	// The add-on quantity is recomputed from the count of active rows, so this runs after the
	// commit, once per workspace, or the deleted person's identity stays billed.
	for (const workspaceId of linkedInWorkspaceIds) {
		try {
			await syncLinkedInAddonQuantity(db, workspaceId)
		} catch (err) {
			logger.warn('account: LinkedIn add-on sync failed', {
				workspaceId,
				error: err instanceof Error ? err.message : String(err),
			})
		}
	}
}
