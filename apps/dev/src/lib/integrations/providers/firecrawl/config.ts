import type { ProviderConfig } from '../../types'

/**
 * Firecrawl, through its hosted MCP server with sign-in (https://mcp.firecrawl.dev/v2/mcp-oauth;
 * the key route at /v2/mcp is not used). Its sign-in details are from its published metadata at
 * https://www.firecrawl.dev/.well-known/oauth-authorization-server (checked 28 Dec 2026).
 *
 * The client is registered once for Maskin's callback (`/api/integrations/firecrawl/callback` on
 * each public origin) through Firecrawl's open registration (RFC 7591, public clients only), with
 * scripts/register-oauth-client.mjs firecrawl https://www.firecrawl.dev/.well-known/oauth-authorization-server --auth-method none;
 * only FIRECRAWL_CLIENT_ID is set.
 *
 * The person signs in in the browser and approves one Firecrawl team. The free plan has 1,000
 * credits a month and the server is not plan-gated. Firecrawl does not say where data is stored;
 * its subprocessors are in the US.
 *
 * Tools carry no curated read list: they are classified from the server's own annotations and
 * names, and an unknown tool is a write. Not yet signed in against the live server.
 */
export const config: ProviderConfig = {
	name: 'firecrawl',
	displayName: 'Firecrawl',
	description: 'Scrape, crawl and search web pages and read them as clean text, through Firecrawl.',

	auth: {
		type: 'oauth2',
		config: {
			authorizationUrl: 'https://www.firecrawl.dev/api/oauth/authorize',
			tokenUrl: 'https://www.firecrawl.dev/api/oauth/token',
			revokeUrl: 'https://www.firecrawl.dev/api/oauth/revoke',
			scopes: ['firecrawl:global', 'offline_access'],
			pkce: true,
			tokenAuthMethod: 'none',
			clientIdEnv: 'FIRECRAWL_CLIENT_ID',
		},
	},

	// No webhook or events block: data is read on demand through the MCP.

	mcp: {
		command: 'npx',
		args: ['-y', 'mcp-remote', 'https://mcp.firecrawl.dev/v2/mcp-oauth'],
		envKey: 'FIRECRAWL_TOKEN',
		server: {
			type: 'http',
			url: 'https://mcp.firecrawl.dev/v2/mcp-oauth',
			headers: { Authorization: 'Bearer ${FIRECRAWL_TOKEN}' },
		},
	},
}
