import type { Database } from '@maskin/db'
import { INTEGRATION_STATUS_ACTIVE, integrations } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { TokenManager } from '../integrations/oauth/token-manager'
import { getProvider } from '../integrations/registry'
import { logger } from '../logger'
import type { IntegrationConfig } from '../types'
import { createGithubLinkLookup } from './service'

/** The lookup the route uses: this server's database, token minting and logger. */
export const githubLinkLookup = createGithubLinkLookup<Database>({
	async listConnections(db, workspaceId) {
		const rows = await db
			.select({ id: integrations.id, config: integrations.config })
			.from(integrations)
			.where(
				and(
					eq(integrations.workspaceId, workspaceId),
					eq(integrations.provider, 'github'),
					eq(integrations.providerMode, 'registered'),
					eq(integrations.status, INTEGRATION_STATUS_ACTIVE),
				),
			)
		return rows.map((row) => {
			const login = (row.config as IntegrationConfig | null)?.owner_login
			return { id: row.id, ownerLogin: typeof login === 'string' && login !== '' ? login : null }
		})
	},
	mintToken: (db, connectionId) =>
		new TokenManager().getValidToken(db, connectionId, getProvider('github')),
	fetch: (url, init) => fetch(url, init),
	// Outcome class and client label only. Never a title, author, branch, owner or repo.
	record: ({ outcome, client, cached }) =>
		logger.info('github_link_lookup', { outcome, client, cached }),
})
