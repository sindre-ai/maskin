import { describe, expect, it } from 'vitest'
import { GATEWAY_PROVIDERS } from '../../../../lib/integrations/mcp-gateway'
import { RESEARCH_TOOLS_PROVIDERS } from '../../../../lib/integrations/providers/research-tools'
import { getProvider, listProviders } from '../../../../lib/integrations/registry'
import { classifyTool } from '../../../../lib/integrations/tool-kinds'

// Every one is a public client (PKCE, no secret), so only the client id is set.
const CASES = [
	{
		name: 'semrush',
		displayName: 'Semrush',
		authorizationUrl: 'https://api.semrush.com/apis/v4/auth/v0/oauth2/auth',
		tokenUrl: 'https://api.semrush.com/apis/v4-raw/auth/v1/oauth2/access_token',
		scopes: ['mcp.access'],
		mcpUrl: 'https://mcp.semrush.com/v2/mcp',
		envKey: 'SEMRUSH_TOKEN',
		clientIdEnv: 'SEMRUSH_CLIENT_ID',
	},
	{
		name: 'ahrefs',
		displayName: 'Ahrefs',
		authorizationUrl: 'https://app.ahrefs.com/web/oauth/authorize',
		tokenUrl: 'https://ahrefs.com/oauth/token',
		scopes: ['apiv3-mcp'],
		mcpUrl: 'https://api.ahrefs.com/mcp/mcp',
		envKey: 'AHREFS_TOKEN',
		clientIdEnv: 'AHREFS_CLIENT_ID',
	},
	{
		name: 'tavily',
		displayName: 'Tavily',
		authorizationUrl: 'https://mcp.tavily.com/authorize',
		tokenUrl: 'https://mcp.tavily.com/token',
		scopes: ['openid', 'offline_access'],
		mcpUrl: 'https://mcp.tavily.com/mcp/',
		envKey: 'TAVILY_TOKEN',
		clientIdEnv: 'TAVILY_CLIENT_ID',
	},
	{
		name: 'firecrawl',
		displayName: 'Firecrawl',
		authorizationUrl: 'https://www.firecrawl.dev/api/oauth/authorize',
		tokenUrl: 'https://www.firecrawl.dev/api/oauth/token',
		scopes: ['firecrawl:global', 'offline_access'],
		mcpUrl: 'https://mcp.firecrawl.dev/v2/mcp-oauth',
		envKey: 'FIRECRAWL_TOKEN',
		clientIdEnv: 'FIRECRAWL_CLIENT_ID',
	},
	{
		name: 'apify',
		displayName: 'Apify',
		authorizationUrl: 'https://console.apify.com/authorize/oauth',
		tokenUrl: 'https://console-backend.apify.com/oauth/apps/token',
		scopes: ['full_api_access'],
		mcpUrl: 'https://mcp.apify.com',
		envKey: 'APIFY_TOKEN',
		clientIdEnv: 'APIFY_CLIENT_ID',
	},
	{
		name: 'context7',
		displayName: 'Context7',
		authorizationUrl: 'https://clerk.context7.com/oauth/authorize',
		tokenUrl: 'https://clerk.context7.com/oauth/token',
		scopes: ['profile', 'email', 'offline_access'],
		mcpUrl: 'https://mcp.context7.com/mcp/oauth',
		envKey: 'CONTEXT7_TOKEN',
		clientIdEnv: 'CONTEXT7_CLIENT_ID',
	},
]

describe.each(CASES)('$displayName provider config', (c) => {
	const config = getProvider(c.name).config

	it('has the right name and display name', () => {
		expect(config.name).toBe(c.name)
		expect(config.displayName).toBe(c.displayName)
	})

	it('signs in at the vendor as a public client with PKCE', () => {
		expect(config.auth.type).toBe('oauth2')
		if (config.auth.type === 'oauth2') {
			expect(config.auth.config.authorizationUrl).toBe(c.authorizationUrl)
			expect(config.auth.config.tokenUrl).toBe(c.tokenUrl)
			expect(config.auth.config.pkce).toBe(true)
			expect(config.auth.config.scopes).toEqual(c.scopes)
			expect(config.auth.config.tokenAuthMethod).toBe('none')
			expect(config.auth.config.clientIdEnv).toBe(c.clientIdEnv)
			expect(config.auth.config.clientSecretEnv).toBeUndefined()
		}
	})

	it('declares the hosted MCP server with a bearer token', () => {
		expect(config.mcp?.envKey).toBe(c.envKey)
		expect(config.mcp?.autoInject).toBeUndefined()
		expect(config.mcp?.server).toEqual({
			type: 'http',
			url: c.mcpUrl,
			headers: { Authorization: `Bearer \${${c.envKey}}` },
		})
	})

	it('is registered and served by the gateway', () => {
		expect(listProviders().map((p) => p.config.name)).toContain(c.name)
		expect(GATEWAY_PROVIDERS.has(c.name)).toBe(true)
	})

	it('treats a tool as a write unless the server marks it read-only', () => {
		expect(classifyTool(c.name, 'delete_record')).toBe('write')
		expect(classifyTool(c.name, 'a_tool_added_later')).toBe('write')
		expect(classifyTool(c.name, 'a_tool_added_later', { readOnlyHint: true })).toBe('read')
		expect(classifyTool(c.name, 'get_record', { readOnlyHint: true, destructiveHint: true })).toBe(
			'write',
		)
	})
})

describe('research-tools providers', () => {
	it('lists exactly the six providers', () => {
		expect([...RESEARCH_TOOLS_PROVIDERS].sort()).toEqual(CASES.map((c) => c.name).sort())
	})
})
