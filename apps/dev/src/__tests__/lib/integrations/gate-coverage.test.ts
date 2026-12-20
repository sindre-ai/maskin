import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { isGatewayable } from '../../../lib/integrations/custom-mcp'
import {
	CANNOT_REACH_PROVIDERS,
	GATE_LIMITS,
	HOSTED_GATED_PROVIDERS,
	PROXIED_GATED_PROVIDERS,
	gatePathsOf,
	hostedRouteFile,
} from '../../../lib/integrations/gate-coverage'
import { GATEWAY_PROVIDERS } from '../../../lib/integrations/mcp-gateway'
import { listProviders } from '../../../lib/integrations/registry'

const srcFile = (relative: string) => new URL(`../../../${relative}`, import.meta.url)

describe('gate coverage', () => {
	const withServer = listProviders()
		.filter((p) => p.config.mcp)
		.map((p) => p.config.name)

	it('finds the providers that have a tool server', () => {
		expect(withServer.length).toBeGreaterThan(50)
	})

	it.each(withServer)(
		'%s with a tool server is behind the gateway, hosted, or listed as out of reach',
		(provider) => {
			expect(
				gatePathsOf(provider),
				`${provider} has a tool server that no gate path covers. Put it behind the gateway (GATEWAY_PROVIDERS), serve it with toolGateFor and list it in HOSTED_GATED_PROVIDERS, front it with a token-holding proxy (PROXIED_GATED_PROVIDERS), or list it in CANNOT_REACH_PROVIDERS with its limit.`,
			).toHaveLength(1)
		},
	)

	it('names only providers that exist and have a tool server', () => {
		const known = new Set(withServer)
		for (const provider of [
			...GATEWAY_PROVIDERS,
			...HOSTED_GATED_PROVIDERS,
			...PROXIED_GATED_PROVIDERS,
			...CANNOT_REACH_PROVIDERS.keys(),
		]) {
			expect(known.has(provider), `${provider} has no tool server in the registry`).toBe(true)
		}
	})

	it('serves every hosted provider through a route that applies the tool gate', () => {
		for (const provider of HOSTED_GATED_PROVIDERS) {
			const file = srcFile(hostedRouteFile(provider))
			expect(existsSync(file), `${hostedRouteFile(provider)} is missing`).toBe(true)
			expect(
				readFileSync(file, 'utf8'),
				`${hostedRouteFile(provider)} does not call toolGateFor`,
			).toContain('toolGateFor(')
		}
	})

	it('points every out-of-reach provider at a limit that is published', () => {
		const ids = new Set(GATE_LIMITS.map((l) => l.id))
		for (const [provider, limit] of CANNOT_REACH_PROVIDERS) {
			expect(ids.has(limit), `${provider} points at an unknown limit ${limit}`).toBe(true)
		}
	})

	it('publishes the limits a person is told about', () => {
		expect(GATE_LIMITS.map((l) => l.id)).toEqual([
			'saved-keys',
			'shell-commands',
			'command-line-servers',
			'private-address-servers',
		])
		for (const limit of GATE_LIMITS) {
			expect(limit.detail.length).toBeGreaterThan(0)
			expect(limit.instead.length).toBeGreaterThan(0)
			expect(`${limit.label}${limit.detail}${limit.instead}`).not.toContain('—')
		}
	})
})

describe('tool servers a workspace adds', () => {
	it('reaches an HTTP server at a public address through the gateway', () => {
		expect(isGatewayable({ type: 'http', url: 'https://tools.example.com/mcp' })).toBe(true)
	})

	it.each([
		['a command-line server', { type: 'stdio' as const }],
		['a placeholder address', { type: 'http' as const, url: '${INTERNAL_URL}/mcp' }],
		['a private address', { type: 'http' as const, url: 'http://10.0.0.5/mcp' }],
		['a loopback address', { type: 'http' as const, url: 'http://localhost:8080/mcp' }],
		['a bare internal name', { type: 'http' as const, url: 'http://tools/mcp' }],
	])('does not reach %s, so it is listed as a limit', (_name, server) => {
		expect(isGatewayable(server)).toBe(false)
		expect(GATE_LIMITS.map((l) => l.id)).toEqual(
			expect.arrayContaining(['command-line-servers', 'private-address-servers']),
		)
	})
})
