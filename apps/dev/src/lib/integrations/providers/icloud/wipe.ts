import type { Database } from '@maskin/db'
import { integrations } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { encryptEnvelope } from '../../../crypto'
import { getKmsProvider } from '../../../keychain-kms'

/**
 * Disconnect deletes the stored app password. The row stays (it is revoked, and the audit trail
 * points at it), but the sealed value is replaced with an empty document under a fresh key, so the
 * old ciphertext and its wrapped key are gone. A row with no credential at all is not allowed
 * outside the undo state, so an empty sealed value is what takes its place.
 */
export async function wipeICloudCredential(
	db: Database,
	row: { id: string; workspaceId: string },
): Promise<void> {
	const sealed = await encryptEnvelope(getKmsProvider(), row.workspaceId, '{}')
	await db
		.update(integrations)
		.set({
			credentials: sealed.credentials,
			dekCiphertext: sealed.dekCiphertext,
			updatedAt: new Date(),
		})
		.where(and(eq(integrations.id, row.id), eq(integrations.workspaceId, row.workspaceId)))
}
