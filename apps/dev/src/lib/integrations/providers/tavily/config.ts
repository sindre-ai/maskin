import type { ProviderConfig } from '../../types'

/**
 * Tavily, through its hosted MCP server (https://mcp.tavily.com/mcp/). Its sign-in details are from
 * its published metadata at https://mcp.tavily.com/.well-known/oauth-authorization-server (checked
 * 28 Dec 2026).
 *
 * The client is registered once for Maskin's callback (`/api/integrations/tavily/callback` on each
 * public origin) through Tavily's open registration (RFC 7591), with
 * scripts/register-oauth-client.mjs tavily https://mcp.tavily.com/.well-known/oauth-authorization-server --auth-method none;
 * PKCE, no secret, so only TAVILY_CLIENT_ID is set.
 *
 * The free plan has 1,000 credits a month and needs no card. Tavily's EU server is only for
 * selected customers, so treat data as stored in the US. The trailing slash on the MCP address is
 * Tavily's own.
 *
 * Tools carry no curated read list: they are classified from the server's own annotations and
 * names, and an unknown tool is a write. Not yet signed in against the live server.
 */
export const config: ProviderConfig = {
	name: 'tavily',
	displayName: 'Tavily',
	description: 'Search the web and read page contents for research, through Tavily.',

	auth: {
		type: 'oauth2',
		config: {
			authorizationUrl: 'https://mcp.tavily.com/authorize',
			tokenUrl: 'https://mcp.tavily.com/token',
			revokeUrl: 'https://mcp.tavily.com/revoke',
			scopes: ['openid', 'offline_access'],
			pkce: true,
			tokenAuthMethod: 'none',
			clientIdEnv: 'TAVILY_CLIENT_ID',
		},
	},

	// No webhook or events block: data is read on demand through the MCP.

	mcp: {
		command: 'npx',
		args: ['-y', 'mcp-remote', 'https://mcp.tavily.com/mcp/'],
		envKey: 'TAVILY_TOKEN',
		server: {
			type: 'http',
			url: 'https://mcp.tavily.com/mcp/',
			headers: { Authorization: 'Bearer ${TAVILY_TOKEN}' },
		},
	},
}
