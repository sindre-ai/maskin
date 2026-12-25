import type { ProviderConfig } from '../../types'

export const ICLOUD_PROVIDER = 'icloud'

/**
 * An iCloud account, connected with the person's Apple ID and an app-specific password (made on
 * their Apple Account page; Apple has no sign-in screen for outside apps). It connects from a
 * two-field form (routes/integrations-icloud.ts), mounted before the generic /api/integrations
 * routes; the generic connect route must not run for it.
 *
 * `auth.type = 'manual'`: there is no redirect and no token Maskin can renew. The two values are one
 * envelope-encrypted Keychain credential (./credentials.ts), read only through getCredential, so
 * every read is checked against the agent's grant and written to the audit trail.
 *
 * MCP is Maskin-hosted, like Deepdots and WordPress: read-only mail, calendar and contacts tools served at
 * `${MASKIN_API_URL}/api/integrations/icloud/mcp` (./mcp-server.ts). The spec references only
 * MASKIN_API_KEY, so the app password is never injected into a session; the route resolves it
 * server-side. `autoInject: false` so each agent opts in (or gets it through an access grant).
 * Nothing in this provider sends, moves, deletes or edits anything: no write call exists in the code.
 */
export const config: ProviderConfig = {
	name: ICLOUD_PROVIDER,
	displayName: 'iCloud',
	description:
		'Search and read your iCloud mail, calendar and contacts (read only). Needs your Apple ID and an app-specific password.',

	auth: { type: 'manual' },

	externalIdDisplay: 'email',

	mcp: {
		envKey: 'ICLOUD_TOKEN',
		autoInject: false,
		server: {
			type: 'http',
			url: '${MASKIN_API_URL}/api/integrations/icloud/mcp',
			headers: {
				Authorization: 'Bearer ${MASKIN_API_KEY}',
				'X-Workspace-Id': '${MASKIN_WORKSPACE_ID}',
			},
		},
	},
}
