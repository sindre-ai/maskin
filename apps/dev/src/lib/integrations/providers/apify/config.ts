import type { ProviderConfig } from '../../types'

/**
 * Apify, through its hosted MCP server (https://mcp.apify.com). Its sign-in details are from its
 * published metadata at https://console-backend.apify.com/.well-known/oauth-authorization-server
 * (checked 28 Dec 2026).
 *
 * The client is registered once for Maskin's callback (`/api/integrations/apify/callback` on each
 * public origin) through Apify's open registration (RFC 7591), with
 * scripts/register-oauth-client.mjs apify https://console-backend.apify.com/.well-known/oauth-authorization-server --auth-method none;
 * PKCE, no secret, so only APIFY_CLIENT_ID is set.
 *
 * The free plan includes the MCP server with $5 of usage a month; Actor runs are charged to the
 * person's own usage. Apify does not say where data is stored.
 *
 * Apify publishes one scope that reaches the API, full_api_access, and the MCP needs it. A
 * read-only agent stays read-only at the MCP gateway (GATEWAY_PROVIDERS), where running an Actor
 * counts as a write unless the server marks it read-only.
 *
 * Tools carry no curated read list: they are classified from the server's own annotations and
 * names, and an unknown tool is a write. Not yet signed in against the live server.
 */
export const config: ProviderConfig = {
	name: 'apify',
	displayName: 'Apify',
	description: 'Run Apify Actors to scrape sites and read the data they collect.',

	auth: {
		type: 'oauth2',
		config: {
			authorizationUrl: 'https://console.apify.com/authorize/oauth',
			tokenUrl: 'https://console-backend.apify.com/oauth/apps/token',
			scopes: ['full_api_access'],
			pkce: true,
			tokenAuthMethod: 'none',
			clientIdEnv: 'APIFY_CLIENT_ID',
		},
	},

	// No webhook or events block: data is read on demand through the MCP.

	mcp: {
		command: 'npx',
		args: ['-y', 'mcp-remote', 'https://mcp.apify.com'],
		envKey: 'APIFY_TOKEN',
		server: {
			type: 'http',
			url: 'https://mcp.apify.com',
			headers: { Authorization: 'Bearer ${APIFY_TOKEN}' },
		},
	},
}
