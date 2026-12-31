import type { ProviderConfig } from '../../types'

/**
 * Ahrefs, through its hosted MCP server (https://api.ahrefs.com/mcp/mcp). Its sign-in details are
 * from its published metadata at https://api.ahrefs.com/.well-known/oauth-authorization-server
 * (checked 28 Dec 2026).
 *
 * The client is registered once for Maskin's callback (`/api/integrations/ahrefs/callback` on each
 * public origin) through Ahrefs's open registration (RFC 7591), with
 * scripts/register-oauth-client.mjs ahrefs https://api.ahrefs.com/.well-known/oauth-authorization-server --auth-method none;
 * PKCE, no secret, so only AHREFS_CLIENT_ID is set.
 *
 * Needs a paid Ahrefs plan (Lite or above). Sign-in ends on a consent screen that creates an
 * MCP-scoped API key with 200,000 units a month. Ahrefs keeps data in the US.
 *
 * LOW CONFIDENCE: the metadata offers the authorization code grant only, no refresh token, and
 * names no token auth method. A long-lived agent session may need the sign-in repeated. If
 * registration says otherwise, follow it. Not yet signed in against the live server.
 *
 * Tools carry no curated read list: they are classified from the server's own annotations and
 * names, and an unknown tool is a write.
 */
export const config: ProviderConfig = {
	name: 'ahrefs',
	displayName: 'Ahrefs',
	description:
		'Research backlinks, keywords and competitor sites in Ahrefs. Needs a paid Ahrefs plan.',

	auth: {
		type: 'oauth2',
		config: {
			authorizationUrl: 'https://app.ahrefs.com/web/oauth/authorize',
			tokenUrl: 'https://ahrefs.com/oauth/token',
			scopes: ['apiv3-mcp'],
			pkce: true,
			tokenAuthMethod: 'none',
			clientIdEnv: 'AHREFS_CLIENT_ID',
		},
	},

	// No webhook or events block: data is read on demand through the MCP.

	mcp: {
		command: 'npx',
		args: ['-y', 'mcp-remote', 'https://api.ahrefs.com/mcp/mcp'],
		envKey: 'AHREFS_TOKEN',
		server: {
			type: 'http',
			url: 'https://api.ahrefs.com/mcp/mcp',
			headers: { Authorization: 'Bearer ${AHREFS_TOKEN}' },
		},
	},
}
