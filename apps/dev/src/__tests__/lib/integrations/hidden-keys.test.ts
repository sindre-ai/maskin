import { describe, expect, it } from 'vitest'
import {
	CLAUDE_TOKEN_HOSTS,
	type SavedKeyMeta,
	hostsForMaskinApi,
	hostsForToolToken,
	planLaunchKeys,
} from '../../../lib/integrations/hidden-keys'

// Fake values only, built at runtime so no token-shaped literal sits in the repo.
const fake = (tag: string) => `fake-${tag}-${'x'.repeat(24)}`
const GRANTED = fake('granted')
const NO_SITES = fake('nosites')
const LONG = `fake-long-${'y'.repeat(2400)}`
const PLAIN = fake('plain')
const TOOL = fake('tool')

const keys = (): Map<string, SavedKeyMeta> =>
	new Map<string, SavedKeyMeta>([
		['KEYCHAIN_BYO_APIKEY_STRIPE', { provider: 'stripe', config: null }],
		[
			'KEYCHAIN_BYO_APIKEY_LINEAR',
			{ provider: 'custom', config: { allowed_sites: ['api.linear.app'] } },
		],
		['KEYCHAIN_BYO_APIKEY_NOSITES', { provider: 'custom', config: {} }],
		[
			'KEYCHAIN_BYO_APIKEY_LONG',
			{ provider: 'custom', config: { allowed_sites: ['long.example.com'] } },
		],
		[
			'KEYCHAIN_BYO_APIKEY_PLAIN',
			{ provider: 'custom', config: { allowed_sites: ['http://intranet.example.com'] } },
		],
		[
			'KEYCHAIN_BYO_APIKEY_QUERY',
			{
				provider: 'custom',
				config: { allowed_sites: ['q.example.com'], site_substitution: { query: true } },
			},
		],
	])

const baseEnv = (): Record<string, string> => ({
	SESSION_ID: 's1',
	KEYCHAIN_BYO_APIKEY_STRIPE: GRANTED,
	KEYCHAIN_BYO_APIKEY_LINEAR: GRANTED,
	KEYCHAIN_BYO_APIKEY_NOSITES: NO_SITES,
	KEYCHAIN_BYO_APIKEY_LONG: LONG,
	KEYCHAIN_BYO_APIKEY_PLAIN: PLAIN,
	KEYCHAIN_BYO_APIKEY_QUERY: GRANTED,
	POSTHOG_TOKEN: TOOL,
})

const servers = [
	{
		posthog: {
			url: 'https://mcp.posthog.com/mcp',
			headers: { Authorization: 'Bearer ${POSTHOG_TOKEN}' },
		},
	},
]

describe('planLaunchKeys, switch off', () => {
	it('returns the environment exactly as it was and declares nothing', () => {
		const env = baseEnv()
		const plan = planLaunchKeys({
			enabled: false,
			env,
			savedKeys: keys(),
			toolTokenNames: new Set(['POSTHOG_TOKEN']),
			servers,
		})
		expect(plan.env).toEqual(baseEnv())
		expect(plan.secrets).toEqual([])
		expect(plan.counts).toMatchObject({
			switch: 'off',
			standIns: 0,
			realKeys: 7,
			realSavedKeys: 6,
			realToolTokens: 1,
			needsSites: 0,
			plainHttp: 0,
		})
		expect(plan.keptReal.every((k) => k.reason === 'switch_off')).toBe(true)
	})

	it('does not change the input object', () => {
		const env = baseEnv()
		planLaunchKeys({
			enabled: true,
			env,
			savedKeys: keys(),
			toolTokenNames: new Set(),
			servers: [],
		})
		expect(env).toEqual(baseEnv())
	})
})

describe('planLaunchKeys, switch on', () => {
	const plan = planLaunchKeys({
		enabled: true,
		env: baseEnv(),
		savedKeys: keys(),
		toolTokenNames: new Set(['POSTHOG_TOKEN']),
		servers,
	})

	it('moves every key that has sites out of the environment, and holds no real value in it', () => {
		const left = JSON.stringify(plan.env)
		for (const value of [GRANTED, LONG, TOOL]) expect(left).not.toContain(value)
		expect(Object.keys(plan.env).sort()).toEqual(
			['KEYCHAIN_BYO_APIKEY_NOSITES', 'KEYCHAIN_BYO_APIKEY_PLAIN', 'SESSION_ID'].sort(),
		)
	})

	it('declares each moved key with its sites: owner list, service default, long value, tool token', () => {
		const by = Object.fromEntries(plan.secrets.map((x) => [x.name, x]))
		expect(by.KEYCHAIN_BYO_APIKEY_STRIPE).toMatchObject({
			hosts: ['api.stripe.com'],
			value: GRANTED,
		})
		expect(by.KEYCHAIN_BYO_APIKEY_LINEAR?.hosts).toEqual(['api.linear.app'])
		// A value over 1500 characters is a secret like any other, so nothing sensitive can spill.
		expect(by.KEYCHAIN_BYO_APIKEY_LONG).toMatchObject({ value: LONG, hosts: ['long.example.com'] })
		expect(by.POSTHOG_TOKEN).toMatchObject({ value: TOOL, hosts: ['mcp.posthog.com'] })
		expect(by.KEYCHAIN_BYO_APIKEY_QUERY).toMatchObject({ query: true })
		expect(by.KEYCHAIN_BYO_APIKEY_LINEAR).not.toHaveProperty('query')
	})

	it('keeps a key with no sites as it is today, and a plain-http key too, and counts them', () => {
		expect(plan.env.KEYCHAIN_BYO_APIKEY_NOSITES).toBe(NO_SITES)
		expect(plan.env.KEYCHAIN_BYO_APIKEY_PLAIN).toBe(PLAIN)
		expect(plan.counts).toEqual({
			switch: 'on',
			standIns: 5,
			realKeys: 2,
			realSavedKeys: 2,
			realToolTokens: 0,
			realPlatformKeys: 0,
			needsSites: 1,
			plainHttp: 1,
		})
		expect(plan.keptReal).toEqual([
			{ name: 'KEYCHAIN_BYO_APIKEY_NOSITES', kind: 'saved_key', reason: 'needs_sites' },
			{ name: 'KEYCHAIN_BYO_APIKEY_PLAIN', kind: 'saved_key', reason: 'plain_http' },
		])
	})

	it('never lists a value in what it reports', () => {
		const reported = JSON.stringify([plan.counts, plan.keptReal])
		for (const value of [GRANTED, NO_SITES, LONG, PLAIN, TOOL])
			expect(reported).not.toContain(value)
	})

	it('only plans keys that are really in the environment', () => {
		const env = baseEnv()
		Reflect.deleteProperty(env, 'KEYCHAIN_BYO_APIKEY_STRIPE')
		const p = planLaunchKeys({
			enabled: true,
			env,
			savedKeys: keys(),
			toolTokenNames: new Set(),
			servers: [],
		})
		expect(p.secrets.map((x) => x.name)).not.toContain('KEYCHAIN_BYO_APIKEY_STRIPE')
	})
})

describe('hostsForToolToken', () => {
	it('collects the https hosts of every server that names the token', () => {
		expect(
			hostsForToolToken('T', [
				{
					a: { url: 'https://one.example.com/mcp', headers: { Authorization: 'Bearer ${T}' } },
					b: { url: 'https://two.example.com', headers: { 'X-Key': '${T}' } },
					c: { url: 'https://other.example.com', headers: { Authorization: 'Bearer ${OTHER}' } },
				},
			]),
		).toEqual(['one.example.com', 'two.example.com'])
	})

	it('gives nothing when a server naming it is not an https address, or none names it', () => {
		const stdio = { s: { command: 'npx', args: ['x'], env: { TOKEN: '${T}' } } }
		const plain = { p: { url: 'http://one.example.com', headers: { A: '${T}' } } }
		expect(hostsForToolToken('T', [stdio])).toBeNull()
		expect(hostsForToolToken('T', [plain])).toBeNull()
		expect(
			hostsForToolToken('T', [
				{ a: { url: 'https://ok.example.com', headers: { A: '${T}' } } },
				stdio,
			]),
		).toBeNull()
		expect(hostsForToolToken('T', [{}])).toBeNull()
	})

	it('a tool token whose server is not https stays real and is counted', () => {
		const plan = planLaunchKeys({
			enabled: true,
			env: { T: TOOL },
			savedKeys: new Map(),
			toolTokenNames: new Set(['T']),
			servers: [{ s: { command: 'npx', env: { A: '${T}' } } }],
		})
		expect(plan.env.T).toBe(TOOL)
		expect(plan.counts).toMatchObject({ standIns: 0, realToolTokens: 1 })
	})
})

describe('platform keys (the Maskin session key and the Claude token)', () => {
	const MASKIN = fake('maskin')
	const CLAUDE = fake('claude')
	const platform = (apiUrl: string) => [
		{ name: 'MASKIN_API_KEY', hosts: hostsForMaskinApi(apiUrl) },
		{ name: 'CLAUDE_OAUTH_ACCESS_TOKEN', hosts: [...CLAUDE_TOKEN_HOSTS] },
	]
	const plan = (enabled: boolean, apiUrl: string, env: Record<string, string>) =>
		planLaunchKeys({
			enabled,
			env,
			savedKeys: new Map(),
			toolTokenNames: new Set(),
			servers: [],
			platformKeys: platform(apiUrl),
		})

	it('only an https Maskin address gives a host for the session key', () => {
		expect(hostsForMaskinApi('https://api.maskin.io')).toEqual(['api.maskin.io'])
		expect(hostsForMaskinApi('https://api.maskin.io/v1')).toEqual(['api.maskin.io'])
		expect(hostsForMaskinApi('http://host.docker.internal:3000')).toBeNull()
		expect(hostsForMaskinApi('')).toBeNull()
	})

	it('with the switch on, both keys leave the env and go out as secrets for their own host', () => {
		const p = plan(true, 'https://api.maskin.io', {
			MASKIN_API_KEY: MASKIN,
			CLAUDE_OAUTH_ACCESS_TOKEN: CLAUDE,
			CLAUDE_OAUTH_EXPIRES_AT: '123',
		})
		expect(p.secrets).toEqual([
			{ name: 'MASKIN_API_KEY', value: MASKIN, hosts: ['api.maskin.io'] },
			{ name: 'CLAUDE_OAUTH_ACCESS_TOKEN', value: CLAUDE, hosts: ['api.anthropic.com'] },
		])
		// The expiry is not a secret: it stays, so Claude Code sees the real time.
		expect(p.env).toEqual({ CLAUDE_OAUTH_EXPIRES_AT: '123' })
		expect(p.counts).toMatchObject({ standIns: 2, realKeys: 0, realPlatformKeys: 0 })
	})

	it('a plain-http Maskin address keeps the session key real and counts it', () => {
		const p = plan(true, 'http://host.docker.internal:3000', {
			MASKIN_API_KEY: MASKIN,
			CLAUDE_OAUTH_ACCESS_TOKEN: CLAUDE,
		})
		expect(p.env.MASKIN_API_KEY).toBe(MASKIN)
		expect(p.secrets.map((x) => x.name)).toEqual(['CLAUDE_OAUTH_ACCESS_TOKEN'])
		expect(p.keptReal).toEqual([
			{ name: 'MASKIN_API_KEY', kind: 'platform_key', reason: 'platform_not_https' },
		])
		expect(p.counts).toMatchObject({ standIns: 1, realKeys: 1, realPlatformKeys: 1 })
	})

	it('no Claude login (another model route) leaves nothing to hide and nothing to count', () => {
		const p = plan(true, 'https://api.maskin.io', { MASKIN_API_KEY: MASKIN })
		expect(p.secrets.map((x) => x.name)).toEqual(['MASKIN_API_KEY'])
		expect(p.counts).toMatchObject({ realKeys: 0, realPlatformKeys: 0 })
	})

	it('with the switch off, nothing moves', () => {
		const env = { MASKIN_API_KEY: MASKIN, CLAUDE_OAUTH_ACCESS_TOKEN: CLAUDE }
		const p = plan(false, 'https://api.maskin.io', env)
		expect(p.env).toEqual(env)
		expect(p.secrets).toEqual([])
		expect(p.counts).toMatchObject({ switch: 'off', standIns: 0, realPlatformKeys: 2 })
	})
})
