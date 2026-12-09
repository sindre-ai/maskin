import type { ProviderConfig } from '../../types'

export const WORDPRESS_PROVIDER = 'wordpress'

/**
 * WordPress.com, through its hosted MCP server (https://public-api.wordpress.com/wpcom/v2/mcp/v1,
 * docs at https://developer.wordpress.com/docs/mcp/, checked 2 Dec 2026). One connection reaches every
 * site on the person's account, and self-hosted sites linked through Jetpack use the same server.
 *
 * Sign-in goes through an app Maskin owns at WordPress.com (client id in WORDPRESS_COM_CLIENT_ID, secret
 * in WORDPRESS_COM_CLIENT_SECRET, callback `/api/integrations/wordpress/callback`). WordPress.com
 * refuses dynamic registration for Maskin (POST /oauth2-1/register answers 400 "Registration failed",
 * 22 Nov and 2 Dec 2026), so the app was made by hand at developer.wordpress.com/apps/new. The
 * newer OAuth 2.1 server (/oauth2-1/*) rejects that app's id ("Invalid client_id"), so sign-in uses the
 * older /oauth2/* server, which the MCP server accepts: on 2 Dec 2026 a code from it was exchanged
 * (HTTP 200, scope global), and the token then initialised the MCP server, listed the account's
 * sites and listed the posts of one site, all HTTP 200.
 *
 * Not verified: a refresh token. The older server returned none (no expires_in either), so the
 * connection is kept as it is until the person disconnects it. PKCE is off because that is the exchange
 * that was tested. No revoke address is set (the older server has none that was found), so
 * disconnecting in Maskin does not revoke the token: the person removes it under Security, Connected
 * applications in their WordPress.com account.
 *
 * The server offers four tools: search, describe, docs (discovery) and execute, which runs any ability,
 * read or write, by name. So `execute` is one tool for the gateway: it is a write, and an agent that is
 * read-only cannot run it. A read-write agent can, and the server asks for the person's confirmation
 * (user_confirmed) on abilities that are not read-only.
 *
 * The person's WordPress.com account decides which abilities exist: the server lists an ability as
 * off until it is switched on at https://my.wordpress.com/me/preferences/mcp/read. Approving a
 * sign-in lets the person pick Read only or Full access, which rewrites those switches.
 */
export const config: ProviderConfig = {
	name: WORDPRESS_PROVIDER,
	displayName: 'WordPress.com',
	description:
		'Read and edit the posts, pages and media of your WordPress.com sites, and of self-hosted sites linked with Jetpack. Needs a paid WordPress.com plan (free sites are not covered) and MCP switched on once in your WordPress.com account settings.',

	auth: {
		type: 'oauth2',
		config: {
			authorizationUrl: 'https://public-api.wordpress.com/oauth2/authorize',
			tokenUrl: 'https://public-api.wordpress.com/oauth2/token',
			scopes: ['global'],
			clientIdEnv: 'WORDPRESS_COM_CLIENT_ID',
			clientSecretEnv: 'WORDPRESS_COM_CLIENT_SECRET',
		},
	},

	// No webhook or events block: data is read on demand through the MCP.

	mcp: {
		command: 'npx',
		args: ['-y', 'mcp-remote', 'https://public-api.wordpress.com/wpcom/v2/mcp/v1'],
		envKey: 'WORDPRESS_COM_TOKEN',
		server: {
			type: 'http',
			url: 'https://public-api.wordpress.com/wpcom/v2/mcp/v1',
			headers: { Authorization: 'Bearer ${WORDPRESS_COM_TOKEN}' },
		},
	},
}
