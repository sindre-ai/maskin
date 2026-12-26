import type { ProviderConfig } from '../../types'

/**
 * Protokol cloud links to one workspace through the one-click connect handshake (routes/integrations-protokol.ts),
 * the same shape as Skjald's: `auth.type: 'manual'` because Maskin makes the signing secret itself. No `webhook`
 * field: the per-link secret is checked by the dedicated route `/api/webhooks/protokol/:token`, not the generic
 * single-secret verifier.
 */
export const config: ProviderConfig = {
	name: 'protokol',
	displayName: 'Protokol',
	description:
		'Decision log — decisions logged in Protokol Cloud arrive as self-reported knowledge pages (doc_type decision_record)',

	auth: {
		type: 'manual',
	},

	events: {
		definitions: [
			{
				entityType: 'knowledge',
				actions: ['created', 'updated'],
				label: 'Decision record',
			},
		],
	},
}
