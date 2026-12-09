import { describe, expect, it } from 'vitest'
import { GATEWAY_PROVIDERS } from '../../../../lib/integrations/mcp-gateway'
import { OWN_APP_PROVIDERS, appIdIsSet } from '../../../../lib/integrations/providers/own-app'
import { WORDPRESS_PROVIDER, config } from '../../../../lib/integrations/providers/wordpress/config'
import { getProvider, listProviders } from '../../../../lib/integrations/registry'
import { classifyTool } from '../../../../lib/integrations/tool-kinds'

// Addresses are from the vendor docs (https://developer.wordpress.com/docs/mcp/), checked 2 Dec 2026.
describe('WordPress.com provider config', () => {
	it('signs in at the older WordPress.com server with the app Maskin owns', () => {
		expect(config.auth.type).toBe('oauth2')
		if (config.auth.type !== 'oauth2') return
		expect(config.auth.config.authorizationUrl).toBe(
			'https://public-api.wordpress.com/oauth2/authorize',
		)
		expect(config.auth.config.tokenUrl).toBe('https://public-api.wordpress.com/oauth2/token')
		expect(config.auth.config.scopes).toEqual(['global'])
		expect(config.auth.config.clientIdEnv).toBe('WORDPRESS_COM_CLIENT_ID')
		expect(config.auth.config.clientSecretEnv).toBe('WORDPRESS_COM_CLIENT_SECRET')
		expect(config.auth.config.customerApp).toBeUndefined()
	})

	it('declares the hosted MCP server with a bearer token', () => {
		expect(config.mcp?.envKey).toBe('WORDPRESS_COM_TOKEN')
		expect(config.mcp?.autoInject).toBeUndefined()
		expect(config.mcp?.server).toEqual({
			type: 'http',
			url: 'https://public-api.wordpress.com/wpcom/v2/mcp/v1',
			headers: { Authorization: 'Bearer ${WORDPRESS_COM_TOKEN}' },
		})
	})

	it('is registered, served by the gateway and offered only with the own-app flag and app id', () => {
		expect(WORDPRESS_PROVIDER).toBe('wordpress')
		expect(getProvider('wordpress').config).toBe(config)
		expect(listProviders().map((p) => p.config.name)).toContain('wordpress')
		expect(GATEWAY_PROVIDERS.has('wordpress')).toBe(true)
		expect(OWN_APP_PROVIDERS).toContain('wordpress')
		expect(appIdIsSet('WORDPRESS_COM_CLIENT_ID', {})).toBe(false)
		expect(appIdIsSet('WORDPRESS_COM_CLIENT_ID', { WORDPRESS_COM_CLIENT_ID: '154631' })).toBe(true)
	})
})

describe('WordPress.com tool kinds', () => {
	it('lets a read-only agent use the three discovery tools only', () => {
		for (const tool of ['search', 'describe', 'docs']) {
			expect(classifyTool('wordpress', tool), tool).toBe('read')
		}
	})

	it('treats execute, which runs any ability, and anything new as a write', () => {
		expect(classifyTool('wordpress', 'execute')).toBe('write')
		expect(classifyTool('wordpress', 'a_tool_added_later')).toBe('write')
	})
})
