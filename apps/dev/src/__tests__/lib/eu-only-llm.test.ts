import type { Database } from '@maskin/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}))

vi.mock('../../lib/crypto', () => ({
	decrypt: (input: string) => input,
	encrypt: (input: string) => input,
}))

vi.mock('../../lib/analytics/eu-only-events', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/analytics/eu-only-events')>()),
	trackEuOnlyCallRefused: vi.fn(),
}))

// A stored token the test marks as unreadable behaves like one sealed under a lost key.
vi.mock('../../lib/workspace-secrets', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../lib/workspace-secrets')>()
	return {
		...actual,
		openSecret: (stored: string, field?: string) => {
			if (stored === 'UNREADABLE') throw new actual.SecretUnreadableError(field ?? 'secret', null)
			return actual.openSecret(stored, field)
		},
	}
})

import { trackEuOnlyCallRefused } from '../../lib/analytics/eu-only-events'
import {
	EU_ONLY_DEFAULT_REGION,
	EU_ONLY_RESERVED_ENV_KEYS,
	euOnlyConfigProblem,
	euOnlyRegion,
	isEuOnlyLlm,
} from '../../lib/eu-only-llm'
import { _resetFeatureFlagConfig } from '../../lib/feature-flags'
import {
	LLM_ROUTE_BEDROCK_EU,
	LlmCredentialsUnavailableError,
	preflightLlmCredentials,
	resolveChatCredentials,
	resolveLlmRoute,
} from '../../lib/llm-routing'
import type { WorkspaceSettings } from '../../lib/types'

const ORIGINAL_ENV = { ...process.env }

beforeEach(() => {
	vi.mocked(trackEuOnlyCallRefused).mockClear()
	// Every other route has something to offer, so a fall through would be visible.
	process.env.MASKIN_FALLBACK_OPENROUTER_KEY = 'sk-or-maskin'
	process.env.MASKIN_FALLBACK_PROVIDER_ONLY = 'none'
	process.env.MASKIN_CLAUDE_PLATFORM_REFRESH_ENABLED = 'false'
})

afterEach(() => {
	process.env = { ...ORIGINAL_ENV }
	_resetFeatureFlagConfig()
})

type Custom = NonNullable<WorkspaceSettings['custom_llm']>

const EU_MODEL = 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0'
const EU_SMALL = 'eu.anthropic.claude-haiku-4-5-20251001-v1:0'

function euCustom(overrides: Partial<Custom> = {}): Custom {
	return {
		enabled: true,
		eu_only: true,
		api_key: 'bedrock-token-123',
		aws_region: 'eu-central-1',
		model: EU_MODEL,
		small_fast_model: EU_SMALL,
		...overrides,
	}
}

/** A workspace that holds every other credential Maskin could route to. */
function settingsWith(custom: Custom | undefined): WorkspaceSettings {
	return {
		display_names: { insight: 'Insight', bet: 'Bet', task: 'Task' },
		statuses: {},
		field_definitions: {},
		relationship_types: [],
		custom_extensions: {},
		enabled_modules: ['work'],
		max_concurrent_sessions: 3,
		llm_keys: { anthropic: 'sk-ant-workspace', openai: 'sk-openai-workspace' },
		billing: { plan: 'pro', status: 'active', hard_cap_usd_cents: 10_000 },
		custom_llm: custom,
	} as WorkspaceSettings
}

function dbWithWorkspace(settings: Record<string, unknown>) {
	const where = vi.fn(() => {
		const promise = Promise.resolve([]) as Promise<unknown[]> & {
			limit: (n: number) => Promise<unknown[]>
		}
		promise.limit = vi.fn(async () => [{ id: 'ws-1', settings }])
		return promise
	})
	return {
		select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where }) }),
	} as unknown as Database
}

const baseParams = {
	db: dbWithWorkspace({
		// A connected Claude subscription too: it must not be reached.
		claude_oauth: {
			primary: { accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3e6 },
		},
	}),
	workspaceId: 'ws-1',
	actorId: 'actor-1',
	enterprise: true,
}

describe('isEuOnlyLlm and euOnlyConfigProblem', () => {
	it('is on only when the endpoint is enabled and eu_only is true', () => {
		expect(isEuOnlyLlm(settingsWith(euCustom()))).toBe(true)
		expect(isEuOnlyLlm(settingsWith(euCustom({ enabled: false })))).toBe(false)
		expect(isEuOnlyLlm(settingsWith(euCustom({ eu_only: false })))).toBe(false)
		expect(isEuOnlyLlm(settingsWith(euCustom({ eu_only: undefined })))).toBe(false)
		expect(isEuOnlyLlm(settingsWith(undefined))).toBe(false)
		expect(isEuOnlyLlm(null)).toBe(false)
	})

	it('defaults the region to Frankfurt', () => {
		expect(euOnlyRegion(euCustom({ aws_region: null }))).toBe(EU_ONLY_DEFAULT_REGION)
		expect(euOnlyRegion(euCustom({ aws_region: ' eu-west-3 ' }))).toBe('eu-west-3')
	})

	it('accepts a complete setting', () => {
		expect(euOnlyConfigProblem(euCustom())).toBeNull()
		expect(euOnlyConfigProblem(euCustom({ aws_region: null, small_fast_model: null }))).toBeNull()
	})

	it.each([
		['no token', { api_key: null }, 'token is missing'],
		['a blank token', { api_key: '  ' }, 'token is missing'],
		['a US region', { aws_region: 'us-east-1' }, 'not in the EU'],
		['an Asian region', { aws_region: 'ap-southeast-1' }, 'not in the EU'],
		['no model', { model: null }, 'model is missing'],
		['a model that is not an EU profile', { model: 'anthropic.claude-sonnet-4-5' }, 'eu.'],
		['a global profile', { model: 'global.anthropic.claude-sonnet-4-5' }, 'eu.'],
		[
			'a small model that is not an EU profile',
			{ small_fast_model: 'us.anthropic.x' },
			'small model',
		],
	] as const)('reports %s', (_name, overrides, fragment) => {
		const problem = euOnlyConfigProblem(euCustom(overrides as Partial<Custom>))
		expect(problem).toContain(fragment)
	})
})

describe('resolveLlmRoute with EU-only on', () => {
	it('returns only the Bedrock route, whatever else is configured', async () => {
		const result = await resolveLlmRoute({
			...baseParams,
			wsSettings: settingsWith(euCustom()),
			// The agent holds its own Anthropic key and asks for a model: both are ignored.
			agent: { provider: 'anthropic', apiKey: 'sk-agent', model: 'claude-opus-5-5' },
			requested: { model: 'claude-opus-5-5', source: 'trigger' },
		})
		expect(result?.route).toBe(LLM_ROUTE_BEDROCK_EU)
		// The value that reaches agent_session_started, and that EU calls are counted by.
		expect(result?.route).toBe('bedrock_eu')
		expect(trackEuOnlyCallRefused).not.toHaveBeenCalled()
		expect(result?.envVars).toMatchObject({
			CLAUDE_CODE_USE_BEDROCK: '1',
			AWS_REGION: 'eu-central-1',
			AWS_BEARER_TOKEN_BEDROCK: 'bedrock-token-123',
			ANTHROPIC_BEDROCK_REGION_PREFIX: 'eu',
			ANTHROPIC_MODEL: EU_MODEL,
			ANTHROPIC_SMALL_FAST_MODEL: EU_SMALL,
			ANTHROPIC_DEFAULT_OPUS_MODEL: EU_MODEL,
			ANTHROPIC_DEFAULT_SONNET_MODEL: EU_MODEL,
			ANTHROPIC_DEFAULT_HAIKU_MODEL: EU_SMALL,
		})
		expect(result?.modelName).toBe(EU_MODEL)
		expect(result?.modelSource).toBe('workspace')
	})

	it('puts nothing in the env that could reach another route', async () => {
		const result = await resolveLlmRoute({
			...baseParams,
			wsSettings: settingsWith(euCustom({ base_url: 'https://elsewhere.example.com' })),
			agent: { provider: 'anthropic', apiKey: 'sk-agent', model: null },
		})
		const keys = Object.keys(result?.envVars ?? {})
		for (const forbidden of [
			'ANTHROPIC_BASE_URL',
			'ANTHROPIC_API_KEY',
			'ANTHROPIC_AUTH_TOKEN',
			'OPENAI_API_KEY',
			'CLAUDE_OAUTH_ACCESS_TOKEN',
			'CLAUDE_OAUTH_REFRESH_TOKEN',
		]) {
			expect(keys).not.toContain(forbidden)
		}
		expect(JSON.stringify(result)).not.toContain('sk-ant-workspace')
		expect(JSON.stringify(result)).not.toContain('sk-or-maskin')
		expect(JSON.stringify(result)).not.toContain('elsewhere.example.com')
	})

	it('uses the main model for the small one when none is set, and the default region when none is set', async () => {
		const result = await resolveLlmRoute({
			...baseParams,
			wsSettings: settingsWith(euCustom({ small_fast_model: null, aws_region: null })),
			agent: { provider: null, apiKey: null, model: null },
		})
		expect(result?.envVars.ANTHROPIC_SMALL_FAST_MODEL).toBe(EU_MODEL)
		expect(result?.envVars.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(EU_MODEL)
		expect(result?.envVars.AWS_REGION).toBe('eu-central-1')
	})

	it('still routes when the workspace is not entitled to bring its own credentials', async () => {
		// The setting can only be saved by an entitled workspace. If entitlement lapses later, the
		// workspace must stop, not run on Maskin's funded route.
		const result = await resolveLlmRoute({
			...baseParams,
			enterprise: false,
			wsSettings: settingsWith(euCustom()),
			agent: { provider: null, apiKey: null, model: null },
		})
		expect(result?.route).toBe(LLM_ROUTE_BEDROCK_EU)
	})

	it('is not used when the setting is switched off, so the other routes work as before', async () => {
		const result = await resolveLlmRoute({
			...baseParams,
			wsSettings: settingsWith(euCustom({ enabled: false, base_url: 'https://x.example.com' })),
			agent: { provider: 'anthropic', apiKey: 'sk-agent', model: null },
		})
		expect(result?.route).not.toBe(LLM_ROUTE_BEDROCK_EU)
	})

	describe('an incomplete setting throws and never falls through', () => {
		it.each([
			['no token', { api_key: null }],
			['a non-EU region', { aws_region: 'us-west-2' }],
			['no model', { model: null }],
			['a model that is not an EU profile', { model: 'claude-sonnet-5-5' }],
		] as const)('%s', async (_name, overrides) => {
			const run = resolveLlmRoute({
				...baseParams,
				wsSettings: settingsWith(euCustom(overrides as Partial<Custom>)),
				agent: { provider: 'anthropic', apiKey: 'sk-agent', model: null },
			})
			await expect(run).rejects.toBeInstanceOf(LlmCredentialsUnavailableError)
			const err = (await run.catch((e) => e)) as LlmCredentialsUnavailableError
			expect(err.detail).toContain('EU-only')
			expect(err.detail).toContain('No other route is tried')
			expect(trackEuOnlyCallRefused).toHaveBeenCalledWith({
				workspaceId: 'ws-1',
				surface: 'agent_start',
				reason: 'incomplete_setting',
			})
			// The person is told to fix EU-only, not to connect a Claude subscription.
			const reason = err.toFailureReason()
			expect(reason.human_message).toContain('EU-only')
			expect(reason.human_message).not.toContain('Connect a Claude subscription')
		})
	})

	it('throws when the saved token cannot be opened, with the token-specific message', async () => {
		const run = resolveLlmRoute({
			...baseParams,
			wsSettings: settingsWith(euCustom({ api_key: 'UNREADABLE' })),
			agent: { provider: null, apiKey: null, model: null },
		})
		const err = (await run.catch((e) => e)) as LlmCredentialsUnavailableError
		expect(err).toBeInstanceOf(LlmCredentialsUnavailableError)
		expect(err.storedKeyUnreadable).toBe(true)
		expect(err.toFailureReason().human_message).toContain('cannot be read')
		expect(err.toFailureReason().human_message).toContain('EU-only')
		expect(trackEuOnlyCallRefused).toHaveBeenCalledWith({
			workspaceId: 'ws-1',
			surface: 'agent_start',
			reason: 'unreadable_token',
		})
	})

	it.each(['openai', 'ollama'])('refuses an agent on the %s provider', async (provider) => {
		const run = resolveLlmRoute({
			...baseParams,
			wsSettings: settingsWith(euCustom()),
			agent: { provider, apiKey: 'sk-agent-key', model: null },
		})
		const err = (await run.catch((e) => e)) as LlmCredentialsUnavailableError
		expect(err).toBeInstanceOf(LlmCredentialsUnavailableError)
		expect(err.toFailureReason().human_message).toContain(`"${provider}" provider`)
		expect(trackEuOnlyCallRefused).toHaveBeenCalledWith({
			workspaceId: 'ws-1',
			surface: 'agent_start',
			reason: 'provider',
		})
	})
})

describe('preflightLlmCredentials with EU-only on', () => {
	const agent = { provider: null, apiKey: null }

	it('passes a complete setting', () => {
		expect(
			preflightLlmCredentials({ wsSettings: settingsWith(euCustom()), enterprise: true, agent }),
		).toBeNull()
	})

	it('names what is missing instead of reporting that nothing is configured', () => {
		const gap = preflightLlmCredentials({
			wsSettings: settingsWith(euCustom({ api_key: null })),
			enterprise: true,
			agent,
		})
		expect(gap?.humanMessage).toContain('EU-only')
		expect(gap?.detail).toContain('token is missing')
	})

	it('refuses an agent on the OpenAI provider even though the workspace holds an OpenAI key', () => {
		const gap = preflightLlmCredentials({
			wsSettings: settingsWith(euCustom()),
			enterprise: true,
			agent: { provider: 'openai', apiKey: 'sk-agent' },
		})
		expect(gap?.humanMessage).toContain('"openai" provider')
	})
})

describe('resolveChatCredentials with EU-only on', () => {
	const workspace = { enterpriseGranted: true, billingOwnerId: null }

	it('returns null even with an agent key, a workspace key and a funded plan', () => {
		expect(
			resolveChatCredentials({
				wsSettings: settingsWith(euCustom()),
				workspace,
				agent: { provider: 'openai', apiKey: 'sk-agent', model: 'gpt-x' },
			}),
		).toBeNull()
		expect(
			resolveChatCredentials({
				wsSettings: settingsWith(euCustom()),
				workspace: { enterpriseGranted: false, billingOwnerId: null },
				agent: { provider: null, apiKey: null, model: null },
			}),
		).toBeNull()
	})

	it('answers as before once EU-only is off, with no refusal event', () => {
		const creds = resolveChatCredentials({
			workspaceId: 'ws-1',
			wsSettings: settingsWith(euCustom({ enabled: false })),
			workspace,
			agent: { provider: 'openai', apiKey: 'sk-agent', model: 'gpt-x' },
		})
		expect(creds?.apiKey).toBe('sk-agent')
		expect(trackEuOnlyCallRefused).not.toHaveBeenCalled()
	})

	it('sends one refusal event naming the chat surface, and only when it knows the workspace', () => {
		const params = {
			wsSettings: settingsWith(euCustom()),
			workspace,
			agent: { provider: null, apiKey: null, model: null },
		}
		resolveChatCredentials({ ...params, workspaceId: 'ws-1' })
		expect(trackEuOnlyCallRefused).toHaveBeenCalledTimes(1)
		expect(trackEuOnlyCallRefused).toHaveBeenCalledWith({
			workspaceId: 'ws-1',
			surface: 'chat',
			reason: 'no_eu_route',
		})
		vi.mocked(trackEuOnlyCallRefused).mockClear()
		expect(resolveChatCredentials(params)).toBeNull()
		expect(trackEuOnlyCallRefused).not.toHaveBeenCalled()
	})
})

describe('EU_ONLY_RESERVED_ENV_KEYS', () => {
	it('covers every variable the route sets, so a user env var cannot replace one', async () => {
		const result = await resolveLlmRoute({
			...baseParams,
			wsSettings: settingsWith(euCustom()),
			agent: { provider: null, apiKey: null, model: null },
		})
		for (const key of Object.keys(result?.envVars ?? {})) {
			expect(EU_ONLY_RESERVED_ENV_KEYS as readonly string[]).toContain(key)
		}
	})
})
