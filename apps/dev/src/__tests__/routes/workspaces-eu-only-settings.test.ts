import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openSecret } from '../../lib/workspace-secrets'
import { jsonRequest } from '../helpers'
import { createTestApp } from '../setup'

const { default: workspacesRoutes } = await import('../../routes/workspaces')

const wsId = '11111111-1111-1111-1111-111111111111'
const TEST_ENCRYPTION_KEY = '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef'
const EU_MODEL = 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0'

beforeEach(() => {
	vi.stubEnv('INTEGRATION_ENCRYPTION_KEY', TEST_ENCRYPTION_KEY)
})
afterEach(() => {
	vi.unstubAllEnvs()
})

function setup(opts: { enterprise: boolean }) {
	const { app, mockResults, calls } = createTestApp(workspacesRoutes, '/api/workspaces')
	mockResults.selectQueue = [
		[{ actorId: 'test-actor-id', role: 'owner' }], // isWorkspaceWriter(caller)
		[{ id: wsId, enterpriseGranted: opts.enterprise, billingOwnerId: null, settings: {} }],
		[{ role: 'owner', type: 'human' }], // isWorkspaceHumanAdminOrOwner(caller)
	]
	mockResults.update = [{ id: wsId, settings: {} }]
	return { app, calls }
}

const patch = (app: ReturnType<typeof setup>['app'], custom_llm: Record<string, unknown>) =>
	app.request(jsonRequest('PATCH', `/api/workspaces/${wsId}`, { settings: { custom_llm } }))

describe('PATCH /api/workspaces/:id with EU-only model calls', () => {
	it('saves a complete setting, with the Bedrock token sealed', async () => {
		const { app, calls } = setup({ enterprise: true })
		const res = await patch(app, {
			enabled: true,
			eu_only: true,
			api_key: 'bedrock-token-abc',
			aws_region: 'eu-west-3',
			model: EU_MODEL,
		})
		expect(res.status).toBe(200)
		const update = calls.updates.find((u) => 'settings' in (u as object)) as {
			settings: { custom_llm: Record<string, unknown> }
		}
		expect(update.settings.custom_llm).toMatchObject({
			enabled: true,
			eu_only: true,
			aws_region: 'eu-west-3',
			model: EU_MODEL,
		})
		const stored = update.settings.custom_llm.api_key as string
		expect(stored).not.toContain('bedrock-token-abc')
		expect(openSecret(stored)).toBe('bedrock-token-abc')
	})

	it.each([
		['a model that is not an EU profile', { model: 'anthropic.claude-sonnet-4-5' }, 'eu.'],
		['a region outside the EU', { aws_region: 'us-east-1', model: EU_MODEL }, 'not in the EU'],
		['no model', { model: null }, 'model is missing'],
	])('400s and writes nothing for %s', async (_name, overrides, fragment) => {
		const { app, calls } = setup({ enterprise: true })
		const res = await patch(app, {
			enabled: true,
			eu_only: true,
			api_key: 'bedrock-token-abc',
			...overrides,
		})
		expect(res.status).toBe(400)
		const body = (await res.json()) as { error: { message: string } }
		expect(body.error.message).toContain(fragment)
		expect(calls.updates).toHaveLength(0)
	})

	it('400s when no token is saved or sent', async () => {
		const { app, calls } = setup({ enterprise: true })
		const res = await patch(app, { enabled: true, eu_only: true, model: EU_MODEL })
		expect(res.status).toBe(400)
		expect(calls.updates).toHaveLength(0)
	})

	it('403s a workspace that is not entitled to bring its own credentials', async () => {
		const { app, calls } = setup({ enterprise: false })
		// No key in the body, so only the EU-only gate can refuse it.
		const res = await patch(app, { enabled: true, eu_only: true, model: EU_MODEL })
		expect(res.status).toBe(403)
		expect(calls.updates).toHaveLength(0)
	})

	it('leaves an ordinary custom endpoint save alone', async () => {
		const { app } = setup({ enterprise: true })
		const res = await patch(app, {
			enabled: true,
			api_key: 'sk-or-byo',
			base_url: 'https://openrouter.ai/api',
			model: 'anthropic/claude',
		})
		expect(res.status).toBe(200)
	})
})
