import type { Database } from '@maskin/db'
import { integrations } from '@maskin/db'
import { eq, sql } from 'drizzle-orm'
import { logger } from '../logger'

export type ConnectErrorStage = 'token_exchange' | 'people_id_fetch' | 'post_install'

const MAX_MESSAGE_LENGTH = 500

/** Strip anything that looks like a token or secret, and cap the length. */
export function sanitizeConnectError(err: unknown): string {
	const raw = err instanceof Error ? err.message : String(err)
	return raw
		.replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer [redacted]')
		.replace(
			/\b(access_token|refresh_token|id_token|client_secret|code|code_verifier)(["']?\s*[:=]\s*["']?)[^\s&"',}]+/gi,
			'$1$2[redacted]',
		)
		.slice(0, MAX_MESSAGE_LENGTH)
}

/**
 * Keep why a connect failed on the integration row (config.connect_error), so the
 * cause can be read after a restart. Message only, never credentials. Never throws:
 * a failed write must not change the redirect the user gets. A later successful
 * connect rewrites config and so clears it.
 */
export async function recordConnectError(
	db: Database,
	integrationId: string,
	stage: ConnectErrorStage,
	err: unknown,
): Promise<void> {
	try {
		const value = { stage, message: sanitizeConnectError(err), at: new Date().toISOString() }
		await db
			.update(integrations)
			.set({
				config: sql`coalesce(${integrations.config}, '{}'::jsonb) || ${JSON.stringify({ connect_error: value })}::jsonb`,
			})
			.where(eq(integrations.id, integrationId))
	} catch (writeErr) {
		logger.warn('Could not record connect error on integration row', {
			integrationId,
			stage,
			error: writeErr instanceof Error ? writeErr.message : String(writeErr),
		})
	}
}
