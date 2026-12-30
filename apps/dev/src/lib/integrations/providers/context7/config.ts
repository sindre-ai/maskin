import type { ProviderConfig } from '../../types'

/**
 * Context7, through its hosted MCP server with sign-in (https://mcp.context7.com/mcp/oauth; the
 * key route at /mcp is not used). Its sign-in details are from the published metadata at
 * https://mcp.context7.com/.well-known/oauth-authorization-server (checked 28 Dec 2026). The
 * server's resource details name two sign-in servers; this uses the first, Clerk at
 * clerk.context7.com.
 *
 * The client is registered once for Maskin's callback (`/api/integrations/context7/callback` on
 * each public origin) through its open registration (RFC 7591), with
 * scripts/register-oauth-client.mjs context7 https://mcp.context7.com/.well-known/oauth-authorization-server --auth-method none;
 * PKCE, no secret, so only CONTEXT7_CLIENT_ID is set.
 *
 * Free for 1,000 calls a month, Pro is $10 a seat. It serves public library documentation, so it
 * carries little customer data. Indexed docs are stored in the US and the EU.
 *
 * LOW CONFIDENCE: the scopes follow what the metadata lists for the server; the second sign-in
 * server (context7.com) is the fallback if Clerk refuses. Not yet signed in against the live server.
 *
 * Tools carry no curated read list: they are classified from the server's own annotations and
 * names, and an unknown tool is a write.
 */
export const config: ProviderConfig = {
	name: 'context7',
	displayName: 'Context7',
	description: 'Look up current documentation and code examples for software libraries.',

	auth: {
		type: 'oauth2',
		config: {
			authorizationUrl: 'https://clerk.context7.com/oauth/authorize',
			tokenUrl: 'https://clerk.context7.com/oauth/token',
			revokeUrl: 'https://clerk.context7.com/oauth/token/revoke',
			scopes: ['profile', 'email', 'offline_access'],
			pkce: true,
			tokenAuthMethod: 'none',
			clientIdEnv: 'CONTEXT7_CLIENT_ID',
		},
	},

	// No webhook or events block: documentation is read on demand through the MCP.

	mcp: {
		command: 'npx',
		args: ['-y', 'mcp-remote', 'https://mcp.context7.com/mcp/oauth'],
		envKey: 'CONTEXT7_TOKEN',
		server: {
			type: 'http',
			url: 'https://mcp.context7.com/mcp/oauth',
			headers: { Authorization: 'Bearer ${CONTEXT7_TOKEN}' },
		},
	},
}
