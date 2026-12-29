import type { ProviderConfig } from '../../types'

/**
 * Semrush, through its hosted MCP server (https://mcp.semrush.com/v2/mcp). Its sign-in details are
 * from its published metadata at https://mcp.semrush.com/.well-known/oauth-authorization-server
 * (checked 28 Dec 2026).
 *
 * The client is registered once for Maskin's callback (`/api/integrations/semrush/callback` on each
 * public origin) through Semrush's open registration (RFC 7591, public clients only), with
 * scripts/register-oauth-client.mjs semrush https://mcp.semrush.com/.well-known/oauth-authorization-server --auth-method none;
 * only SEMRUSH_CLIENT_ID is set.
 *
 * Needs a Semrush plan that includes the MCP (Semrush One Starter or Pro+, or SEO Classic Pro or
 * Guru). Semrush keeps service data in US data centres.
 *
 * LOW CONFIDENCE: the published resource details list the bearer method as "body" while the docs
 * use a header. This follows the docs. If the first call is refused, check that before anything else.
 * Not yet signed in against the live server.
 *
 * Tools carry no curated read list: they are classified from the server's own annotations and
 * names, and an unknown tool is a write.
 */
export const config: ProviderConfig = {
	name: 'semrush',
	displayName: 'Semrush',
	description:
		'Research keywords, domains, backlinks and competitors in Semrush. Needs a Semrush plan that includes the MCP.',

	auth: {
		type: 'oauth2',
		config: {
			authorizationUrl: 'https://api.semrush.com/apis/v4/auth/v0/oauth2/auth',
			tokenUrl: 'https://api.semrush.com/apis/v4-raw/auth/v1/oauth2/access_token',
			revokeUrl: 'https://api.semrush.com/apis/v4/auth/v1/oauth2/revoke',
			scopes: ['mcp.access'],
			pkce: true,
			tokenAuthMethod: 'none',
			clientIdEnv: 'SEMRUSH_CLIENT_ID',
		},
	},

	// No webhook or events block: data is read on demand through the MCP.

	mcp: {
		command: 'npx',
		args: ['-y', 'mcp-remote', 'https://mcp.semrush.com/v2/mcp'],
		envKey: 'SEMRUSH_TOKEN',
		server: {
			type: 'http',
			url: 'https://mcp.semrush.com/v2/mcp',
			headers: { Authorization: 'Bearer ${SEMRUSH_TOKEN}' },
		},
	},
}
