import type { ProviderConfig } from '../../types'

export const WOOCOMMERCE_PROVIDER = 'woocommerce'

/**
 * WooCommerce, through the store's hosted MCP server on WordPress.com
 * (https://woocommerce.com/document/woocommerce-ai/mcp-server/ and
 * https://developer.woocommerce.com/docs/features/mcp/, read 2 Dec 2026). The server address is
 * https://public-api.wordpress.com/wpcom/v2/sites/{site}/woocommerce-ai-mcp/v1, where {site} is the
 * store. {value} is the store's address (customerValue), kept next to the app id.
 *
 * Sign-in is WordPress.com OAuth, the same older /oauth2/* server as the WordPress.com tool: the
 * store owner makes an app at developer.wordpress.com/apps/new with the callback Settings shows and
 * pastes its id and secret with the store address (customerApp). WordPress.com refuses dynamic
 * registration for Maskin (HTTP 400 "Registration failed", 22 Nov and 2 Dec 2026), so Maskin has no
 * app of its own for stores. The sign-in step itself was tried on 2 Dec 2026 with another app (code
 * exchange HTTP 200, scope global), and that token was accepted by the WordPress.com MCP server.
 *
 * Not verified: the store-level server. No WooCommerce store is connected to the account used for
 * the test, so neither the {site} part (domain or numeric id) nor the tool names have been called.
 * The tools are classified from the server's own annotations and names, and an unknown tool is a
 * write. WooCommerce still labels its MCP support developer preview, the store must be connected
 * to WordPress.com (Jetpack), and an admin must switch the MCP server on under WooCommerce, Settings,
 * WooCommerce AI, Advanced.
 *
 * Left out: the direct route with a WooCommerce REST key in an X-MCP-API-Key header, and the older
 * plugin and application password route.
 */
export const config: ProviderConfig = {
	name: WOOCOMMERCE_PROVIDER,
	displayName: 'WooCommerce',
	description:
		'List and update products and orders in your WooCommerce store. The store must be connected to WordPress.com, an admin switches on the store MCP server (developer preview), and you paste your own WordPress.com app id and secret here.',

	auth: {
		type: 'oauth2',
		config: {
			authorizationUrl: 'https://public-api.wordpress.com/oauth2/authorize',
			tokenUrl: 'https://public-api.wordpress.com/oauth2/token',
			scopes: ['global'],
			customerApp: true,
			customerValue: {
				label: 'Store address',
				placeholder: 'shop.example.com',
				help: 'The address of your WooCommerce store, without https://. The store must be connected to WordPress.com.',
				kind: 'host',
			},
			clientIdEnv: 'WOOCOMMERCE_CLIENT_ID',
			clientSecretEnv: 'WOOCOMMERCE_CLIENT_SECRET',
		},
	},

	// No webhook or events block: data is read on demand through the MCP.

	mcp: {
		command: 'npx',
		args: [
			'-y',
			'mcp-remote',
			'https://public-api.wordpress.com/wpcom/v2/sites/{value}/woocommerce-ai-mcp/v1',
		],
		envKey: 'WOOCOMMERCE_TOKEN',
		server: {
			type: 'http',
			url: 'https://public-api.wordpress.com/wpcom/v2/sites/{value}/woocommerce-ai-mcp/v1',
			headers: { Authorization: 'Bearer ${WOOCOMMERCE_TOKEN}' },
		},
	},
}
