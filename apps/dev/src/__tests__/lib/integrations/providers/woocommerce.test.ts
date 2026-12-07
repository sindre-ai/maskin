import { describe, expect, it } from 'vitest'
import { CustomerValueError, fillCustomerValue } from '../../../../lib/integrations/customer-value'
import { GATEWAY_PROVIDERS } from '../../../../lib/integrations/mcp-gateway'
import {
	WOOCOMMERCE_PROVIDER,
	config,
} from '../../../../lib/integrations/providers/woocommerce/config'
import { getProvider, listProviders } from '../../../../lib/integrations/registry'
import { classifyTool } from '../../../../lib/integrations/tool-kinds'

// Addresses are from the vendor docs (https://woocommerce.com/document/woocommerce-ai/mcp-server/), checked 2 Dec 2026.
const authConfig = () => {
	if (config.auth.type !== 'oauth2') throw new Error('not oauth2')
	return config.auth.config
}

describe('WooCommerce provider config', () => {
	it('signs in at WordPress.com with the store owner’s own app and asks for the store address', () => {
		const auth = authConfig()
		expect(auth.authorizationUrl).toBe('https://public-api.wordpress.com/oauth2/authorize')
		expect(auth.tokenUrl).toBe('https://public-api.wordpress.com/oauth2/token')
		expect(auth.scopes).toEqual(['global'])
		expect(auth.customerApp).toBe(true)
		expect(auth.customerValue?.kind).toBe('host')
		expect(auth.tokenAuthMethod).toBeUndefined()
		expect(auth.clientSecretEnv).toBe('WOOCOMMERCE_CLIENT_SECRET')
	})

	it('serves the store server at the WordPress.com address with the store in the path', () => {
		expect(config.mcp?.envKey).toBe('WOOCOMMERCE_TOKEN')
		expect(config.mcp?.server).toEqual({
			type: 'http',
			url: 'https://public-api.wordpress.com/wpcom/v2/sites/{value}/woocommerce-ai-mcp/v1',
			headers: { Authorization: 'Bearer ${WOOCOMMERCE_TOKEN}' },
		})
	})

	it('is registered and served by the gateway', () => {
		expect(WOOCOMMERCE_PROVIDER).toBe('woocommerce')
		expect(getProvider('woocommerce').config).toBe(config)
		expect(listProviders().map((p) => p.config.name)).toContain('woocommerce')
		expect(GATEWAY_PROVIDERS.has('woocommerce')).toBe(true)
	})

	it('treats a tool as a write unless the server marks it read-only', () => {
		expect(classifyTool('woocommerce', 'delete_product')).toBe('write')
		expect(classifyTool('woocommerce', 'a_tool_added_later')).toBe('write')
		expect(classifyTool('woocommerce', 'a_tool_added_later', { readOnlyHint: true })).toBe('read')
	})
})

describe('WooCommerce store address', () => {
	const url = config.mcp?.server?.type === 'http' ? config.mcp.server.url : ''
	const spec = authConfig().customerValue

	it('puts a store host name into the server address', () => {
		expect(fillCustomerValue(url, spec, ' Shop.Example.com ')).toBe(
			'https://public-api.wordpress.com/wpcom/v2/sites/shop.example.com/woocommerce-ai-mcp/v1',
		)
	})

	it('refuses anything that is not a plain public host name', () => {
		for (const bad of [
			'https://shop.example.com',
			'shop.example.com/x',
			'a.com?b=1',
			'127.0.0.1',
			'shop.local',
			'',
		]) {
			expect(() => fillCustomerValue(url, spec, bad), bad).toThrow(CustomerValueError)
		}
	})
})
