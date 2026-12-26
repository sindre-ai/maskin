import type { Database } from '@maskin/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}))
vi.mock('../../lib/crypto', () => ({
	decrypt: (input: string) => input,
	encrypt: (input: string) => input,
}))

import {
	DeviceRouteRefusedError,
	LLM_ROUTE_CUSTOM,
	LLM_ROUTE_OAUTH,
	type PinnedModel,
	type RequestedModel,
	preflightLlmCredentials,
	resolveLlmRoute,
} from '../../lib/llm-routing'
import type { WorkspaceSettings } from '../../lib/types'

const LAPTOP_MODEL = 'qwen3.6-35b-a3b'
const ALLOWED_AGENT = '11111111-1111-4111-8111-111111111111'
const OTHER_AGENT = '22222222-2222-4222-8222-222222222222'

beforeEach(() => {
	process.env.MASKIN_CLAUDE_PLATFORM_REFRESH_ENABLED = 'false'
})
afterEach(() => {
	vi.restoreAllMocks()
})

function settings(
	device: { only_when_named: boolean; allowed_agent_ids: string[] } | undefined = {
		only_when_named: true,
		allowed_agent_ids: [ALLOWED_AGENT],
	},
	custom: Partial<NonNullable<WorkspaceSettings['custom_llm']>> = {},
): WorkspaceSettings {
	return {
		display_names: { insight: 'Insight', bet: 'Bet', task: 'Task' },
		statuses: {},
		field_definitions: {},
		relationship_types: [],
		custom_extensions: {},
		enabled_modules: ['work'],
		max_concurrent_sessions: 3,
		llm_keys: {},
		custom_llm: {
			enabled: true,
			base_url: 'https://laptop.example.com',
			api_key: 'tunnel-key',
			model: 'unused-workspace-model',
			...(device ? { device } : {}),
			...custom,
		},
	} as WorkspaceSettings
}

/** A workspace row with a live Claude subscription, so "ahead of the subscription" is a real test. */
function dbWithSubscription(): Database {
	const row = {
		id: 'ws-1',
		settings: {
			claude_oauth: {
				encryptedAccessToken: 'oauth-access',
				encryptedRefreshToken: 'oauth-refresh',
				expiresAt: Date.now() + 60 * 60 * 1000,
				scopes: ['read'],
				subscriptionType: 'pro',
			},
		},
	}
	const where = vi.fn(() => {
		const promise = Promise.resolve([]) as Promise<unknown[]> & {
			limit: (n: number) => Promise<unknown[]>
		}
		promise.limit = vi.fn(async () => [row])
		return promise
	})
	return {
		select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where }) }),
	} as unknown as Database
}

/** A workspace whose subscription is dry: no row, so OAuth yields nothing. */
function dbWithoutSubscription(): Database {
	const where = vi.fn(() => {
		const promise = Promise.resolve([]) as Promise<unknown[]> & {
			limit: (n: number) => Promise<unknown[]>
		}
		promise.limit = vi.fn(async () => [])
		return promise
	})
	return {
		select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where }) }),
	} as unknown as Database
}

const trigger = (model: string): RequestedModel => ({ model, source: 'trigger' })

function resolve(
	over: {
		db?: Database
		wsSettings?: WorkspaceSettings
		actorId?: string
		agent?: { model?: string | null }
		requested?: RequestedModel | null
		pinned?: PinnedModel | null
		holdsSendOrCredential?: boolean
		probe?: (baseUrl: string, apiKey: string) => Promise<boolean>
	} = {},
) {
	return resolveLlmRoute({
		db: over.db ?? dbWithSubscription(),
		workspaceId: 'ws-1',
		actorId: over.actorId ?? ALLOWED_AGENT,
		wsSettings: over.wsSettings ?? settings(),
		enterprise: true,
		agent: over.agent ?? {},
		requested: over.requested,
		pinned: over.pinned,
		agentHoldsSendOrCredential: over.holdsSendOrCredential ?? false,
		deviceProbe: over.probe ?? (async () => true),
	})
}

describe('laptop route: a session that names the laptop model', () => {
	it('starts on the custom endpoint with that model, ahead of a live Claude subscription', async () => {
		const result = await resolve({ requested: trigger(LAPTOP_MODEL) })
		expect(result?.route).toBe(LLM_ROUTE_CUSTOM)
		expect(result?.modelName).toBe(LAPTOP_MODEL)
		expect(result?.modelSource).toBe('trigger')
		expect(result?.location).toBe('your machine')
		expect(result?.envVars.ANTHROPIC_BASE_URL).toBe('https://laptop.example.com')
		expect(result?.envVars.ANTHROPIC_AUTH_TOKEN).toBe('tunnel-key')
		// The workspace's own model setting is not used: the session asked by name.
		expect(result?.envVars.ANTHROPIC_MODEL).toBe(LAPTOP_MODEL)
		expect(result?.envVars.CLAUDE_OAUTH_ACCESS_TOKEN).toBeUndefined()
	})

	it('counts a model named by the agent itself, and a resumed session pinned to it', async () => {
		const byAgent = await resolve({ agent: { model: LAPTOP_MODEL } })
		expect(byAgent?.route).toBe(LLM_ROUTE_CUSTOM)
		expect(byAgent?.modelSource).toBe('agent')
		const resumed = await resolve({ pinned: { model: LAPTOP_MODEL, source: 'session' } })
		expect(resumed?.route).toBe(LLM_ROUTE_CUSTOM)
		expect(resumed?.modelSource).toBe('session')
	})

	it('goes through the on-demand tool loader with a pin list, and is told the 64k window', async () => {
		const env = (await resolve({ requested: trigger(LAPTOP_MODEL) }))?.envVars
		expect(env?.MASKIN_TOOL_LOADER).toBe('1')
		expect(env?.MASKIN_TOOL_PIN).toBe(
			'mcp__maskin__post_conversation_message,mcp__maskin__create_comment',
		)
		expect(env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('65536')
		expect(env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined()
		expect(env?.MASKIN_DEVICE_ROUTE).toBe('1')
		expect(env?.MASKIN_DEVICE_SILENCE_MS).toBe('125000')
		expect(env?.MASKIN_DEVICE_REPEAT_LIMIT).toBe('5')
		// No [1m] marker: the window is 64k, not 1M.
		expect(env?.ANTHROPIC_MODEL).not.toContain('[1m]')
	})
})

describe('laptop route: a session that does not name it', () => {
	it('stays on the subscription when one is live', async () => {
		const result = await resolve({ agent: { model: 'claude-sonnet-5-5' } })
		expect(result?.route).toBe(LLM_ROUTE_OAUTH)
		expect(result?.envVars.ANTHROPIC_BASE_URL).toBeUndefined()
	})

	it('never reaches the endpoint when the subscription is dry', async () => {
		const probe = vi.fn(async () => true)
		const result = await resolve({ db: dbWithoutSubscription(), probe })
		// Nothing else is configured, so nothing resolves; the laptop endpoint is not a fallback.
		expect(result).toBeNull()
		expect(probe).not.toHaveBeenCalled()
	})

	it("still serves every session when only-when-named is off (today's behaviour)", async () => {
		const result = await resolve({
			db: dbWithoutSubscription(),
			wsSettings: settings({ only_when_named: false, allowed_agent_ids: [] }),
		})
		expect(result?.route).toBe(LLM_ROUTE_CUSTOM)
		expect(result?.envVars.ANTHROPIC_MODEL).toBe('unused-workspace-model')
		expect(result?.location).toBeUndefined()
	})

	it('does not count as a credential for the start check when it serves only named sessions', () => {
		const gap = preflightLlmCredentials({
			wsSettings: settings(),
			enterprise: true,
			agent: { provider: 'anthropic', apiKey: null },
		})
		expect(gap).not.toBeNull()
	})
})

describe('laptop route: refusals never fall back to Claude', () => {
	async function refusal(over: Parameters<typeof resolve>[0]) {
		const err = await resolve({ requested: trigger(LAPTOP_MODEL), ...over }).catch((e) => e)
		expect(err).toBeInstanceOf(DeviceRouteRefusedError)
		return err as DeviceRouteRefusedError
	}

	it('endpoint unreachable: fails with its own reason, though a subscription is live', async () => {
		const err = await refusal({ probe: async () => false })
		expect(err.toFailureReason().reason_code).toBe('device_unreachable')
	})

	it('endpoint not complete: no key', async () => {
		const err = await refusal({
			wsSettings: settings(undefined, {
				api_key: null,
				device: { only_when_named: true, allowed_agent_ids: [ALLOWED_AGENT] },
			}),
		})
		expect(err.deviceReason).toBe('device_not_set_up')
	})

	it('endpoint not set to serve only named sessions', async () => {
		const err = await refusal({
			wsSettings: settings({ only_when_named: false, allowed_agent_ids: [ALLOWED_AGENT] }),
		})
		expect(err.deviceReason).toBe('device_not_set_up')
	})

	it('endpoint disabled', async () => {
		const err = await refusal({
			wsSettings: settings(undefined, {
				enabled: false,
				device: { only_when_named: true, allowed_agent_ids: [ALLOWED_AGENT] },
			}),
		})
		expect(err.deviceReason).toBe('device_not_set_up')
	})

	it('agent not on the allow list: refused before the laptop is touched', async () => {
		const probe = vi.fn(async () => true)
		const err = await refusal({ actorId: OTHER_AGENT, probe })
		expect(err.toFailureReason().reason_code).toBe('device_not_allowed')
		expect(probe).not.toHaveBeenCalled()
	})

	it('empty allow list: nobody may use it', async () => {
		const err = await refusal({
			wsSettings: settings({ only_when_named: true, allowed_agent_ids: [] }),
		})
		expect(err.toFailureReason().reason_code).toBe('device_not_allowed')
	})

	it('agent that holds a send tool or a saved credential, though it is on the list', async () => {
		const probe = vi.fn(async () => true)
		const err = await refusal({ holdsSendOrCredential: true, probe })
		expect(err.toFailureReason().reason_code).toBe('device_not_allowed')
		expect(probe).not.toHaveBeenCalled()
	})

	it('a caller that did not look counts as holding one', async () => {
		const err = await resolveLlmRoute({
			db: dbWithSubscription(),
			workspaceId: 'ws-1',
			actorId: ALLOWED_AGENT,
			wsSettings: settings(),
			enterprise: true,
			agent: {},
			requested: trigger(LAPTOP_MODEL),
			deviceProbe: async () => true,
		}).catch((e) => e)
		expect(err).toBeInstanceOf(DeviceRouteRefusedError)
	})

	it('is not credentials-missing: the dispatcher does not retry it', async () => {
		const err = await refusal({ probe: async () => false })
		expect(err.transient).toBe(false)
		expect(err.noCredentialsConfigured).toBe(false)
	})
})
