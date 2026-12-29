import { randomBytes } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestApp } from '../setup'

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111'
const ACTOR_ID = '22222222-2222-4222-8222-222222222222'
const PASSWORD = 'abcdefghijklmnop'

vi.mock('../../lib/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
const analytics = vi.hoisted(() => ({
	trackIntegrationConnected: vi.fn(async () => undefined),
	trackIntegrationConnectStarted: vi.fn(async () => undefined),
}))
vi.mock('../../lib/analytics/integration-events', () => analytics)
const recordEvent = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../lib/events/record-event', () => ({ recordEvent }))
const auditLog = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../lib/integrations/credential-audit', () => ({ insertCredentialAccessLog: auditLog }))
// A key wrapper that wraps nothing, so the envelope path runs without a master key.
vi.mock('../../lib/keychain-kms', () => ({
	getKmsProvider: () => ({
		encrypt: async (_ws: string, dek: Buffer) => `wrapped:${dek.toString('base64')}`,
		decrypt: async () => randomBytes(32),
	}),
}))
const apple = vi.hoisted(() => ({ checkLogins: vi.fn() }))
vi.mock('../../lib/integrations/providers/icloud/client', async (orig) => ({
	...(await orig<typeof import('../../lib/integrations/providers/icloud/client')>()),
	...apple,
}))

async function setup() {
	const routes = (await import('../../routes/integrations-icloud')).default
	return createTestApp(routes, '/api/integrations/icloud', ACTOR_ID)
}

function post(path: string, body?: unknown) {
	return new Request(`http://localhost/api/integrations/icloud/${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'x-workspace-id': WORKSPACE_ID },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	})
}

const goodBody = { apple_id: 'Jane@iCloud.com', app_password: 'abcd-efgh-ijkl-mnop' }

beforeEach(() => {
	apple.checkLogins
		.mockReset()
		.mockResolvedValue({ mail: 'ok', calendar: 'ok', contacts: 'unreachable' })
	auditLog.mockClear()
	recordEvent.mockClear()
	analytics.trackIntegrationConnected.mockClear()
	analytics.trackIntegrationConnectStarted.mockClear()
})

describe('POST /api/integrations/icloud/connect', () => {
	it('refuses a login Apple rejects for every service, and stores nothing', async () => {
		apple.checkLogins.mockResolvedValue({
			mail: 'rejected',
			calendar: 'rejected',
			contacts: 'rejected',
		})
		const { app, calls } = await setup()
		const res = await app.request(post('connect', goodBody))
		expect(res.status).toBe(400)
		const text = await res.text()
		expect(text).toContain('did not accept')
		expect(text).not.toContain(PASSWORD)
		expect(calls.inserts).toHaveLength(0)
		expect(analytics.trackIntegrationConnected).not.toHaveBeenCalled()
	})

	it('answers 502 when Apple cannot be reached for any service, and stores nothing', async () => {
		apple.checkLogins.mockResolvedValue({
			mail: 'unreachable',
			calendar: 'unreachable',
			contacts: 'unreachable',
		})
		const { app, calls } = await setup()
		const res = await app.request(post('connect', goodBody))
		expect(res.status).toBe(502)
		expect(calls.inserts).toHaveLength(0)
	})

	it('refuses a second, different Apple ID in the same workspace', async () => {
		const { app, mockResults, calls } = await setup()
		mockResults.select = [{ id: 'int-1', externalId: 'other@icloud.com' }]
		const res = await app.request(post('connect', goodBody))
		expect(res.status).toBe(409)
		expect(apple.checkLogins).not.toHaveBeenCalled()
		expect(calls.inserts).toHaveLength(0)
	})

	it('stores the login as an envelope and says which services worked', async () => {
		const { app, mockResults, calls } = await setup()
		mockResults.select = []
		const res = await app.request(post('connect', goodBody))

		expect(res.status).toBe(200)
		const json = (await res.json()) as {
			integration_id: string
			services: Record<string, string>
		}
		expect(json.services).toEqual({ mail: 'ok', calendar: 'ok', contacts: 'unreachable' })
		const row = calls.inserts[0] as Record<string, unknown>
		expect(row).toMatchObject({
			id: json.integration_id,
			provider: 'icloud',
			status: 'active',
			externalId: 'jane@icloud.com',
			providerMode: 'registered',
			defaultAgentAccess: 'none',
		})
		// Envelope: a wrapped key sits next to the ciphertext, and the clear password is in neither.
		expect(String(row.dekCiphertext)).toMatch(/^wrapped:/)
		expect(String(row.credentials)).not.toContain(PASSWORD)
		expect(JSON.stringify(calls.inserts)).not.toContain(PASSWORD)
		expect(JSON.stringify(recordEvent.mock.calls)).not.toContain(PASSWORD)
		// Apple was tried with the dashes taken out of the pasted password.
		expect(apple.checkLogins.mock.calls[0]?.[0]).toEqual({
			apple_id: 'jane@icloud.com',
			app_password: PASSWORD,
		})
		expect(auditLog).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ action: 'create', integrationId: json.integration_id }),
		)
		expect(analytics.trackIntegrationConnected).toHaveBeenCalledWith(
			expect.objectContaining({ provider: 'icloud', authType: 'manual' }),
		)
	})

	it('replaces the password in place when the same Apple ID connects again', async () => {
		const { app, mockResults, calls } = await setup()
		mockResults.select = [{ id: 'int-1', externalId: 'jane@icloud.com' }]
		const res = await app.request(post('connect', goodBody))

		expect(res.status).toBe(200)
		expect(((await res.json()) as { integration_id: string }).integration_id).toBe('int-1')
		expect(calls.inserts.some((i) => (i as Record<string, unknown>).provider)).toBe(false)
		const update = calls.updates[0] as Record<string, unknown>
		expect(String(update.dekCiphertext)).toMatch(/^wrapped:/)
		expect(String(update.credentials)).not.toContain(PASSWORD)
	})
})

describe('POST /api/integrations/icloud/connect-started', () => {
	it('records the start with provider icloud and a manual sign-in, and answers 204', async () => {
		const { app } = await setup()
		const res = await app.request(post('connect-started'))
		expect(res.status).toBe(204)
		expect(analytics.trackIntegrationConnectStarted).toHaveBeenCalledWith({
			provider: 'icloud',
			workspaceId: WORKSPACE_ID,
			actorId: ACTOR_ID,
			authType: 'manual',
		})
	})
})
